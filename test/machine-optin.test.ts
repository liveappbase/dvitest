// Pins the machine file's OPT-IN in real vitest runs (a fake `ssh` that records its calls and never
// answers stands for the file's machine, so a run that routes to it tries it and then runs here):
// - A project WITHOUT `machineTargets: true` sees 0.2.1: the pool form with a machine file does not
//   throw; the plugin form with a file and a DVITEST_TARGET that names the file's target runs here,
//   silently, and the machine is never tried. CONTROL: the opted-in project routes to it (the fake
//   ssh is called), and the opted-in POOL form throws, as a pool with targets does.
// - A broken file in an opted-in project, with a DVITEST_TARGET that names its target: the run is
//   here, with ONE line (the file's), exit 0; also when the project has targets of its own and no
//   target has that name. CONTROL: the same name with no file, or with no opt-in, fails the run as
//   in 0.2.1 (DVITEST_TARGET names a target there is not).
// - A name in both the project and the file: the project's target is used, the file's dropped with
//   one line.
// - A paused file target named by DVITEST_TARGET: here, with one line.
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { cleanupFixtures, freshFixture, runFixture, tempDir } from './support/fixture.js'
import { killChildren } from './support/queue.js'
import { freshRemote, runRemote } from './support/remote.js'

afterEach(killChildren)
afterAll(cleanupFixtures)

const GREEN = ['tests/b.test.mjs', 'tests/c.test.mjs']

/** A machine file (0600) with one ssh target `box` whose ssh is a fake that logs and never answers. */
function machine(extra: Record<string, unknown> = {}, raw?: string): { file: string; log: string } {
  const dir = tempDir()
  const log = join(dir, 'ssh.log')
  const ssh = join(dir, 'fake-ssh')
  writeFileSync(ssh, `#!/bin/sh\necho "$*" >> '${log}'\nexit 255\n`)
  chmodSync(ssh, 0o755)
  const file = join(dir, 'targets.json')
  writeFileSync(file, raw ?? JSON.stringify({ targets: [{ name: 'box', transport: 'ssh', host: 'example-host', ssh: [ssh], ...extra }] }))
  chmodSync(file, 0o600)
  return { file, log }
}
const tried = (log: string) => existsSync(log) && readFileSync(log, 'utf8').trim() !== ''
const said = (out: string) => out.split('\n').filter((l) => l.trim().startsWith('dvitest: '))

describe('a project without machineTargets: true sees 0.2.1', () => {
  it('the pool form with a machine file does not throw', async () => {
    const m = machine()
    const dir = freshFixture({ dvitest: {} })
    const r = await runFixture(dir, { args: GREEN, env: { DVITEST_TARGETS_FILE: m.file, DVITEST_TARGET: 'box' } })
    expect(r.code, r.output).toBe(0)
    expect(r.output).not.toMatch(/used as a pool/)
  })
  it('CONTROL: the opted-in pool form throws, as a pool with targets does', async () => {
    const m = machine()
    const dir = freshFixture({ dvitest: { machineTargets: true } as never })
    const r = await runFixture(dir, { args: GREEN, env: { DVITEST_TARGETS_FILE: m.file } })
    expect(r.code).not.toBe(0)
    expect(r.output).toMatch(/targets are set on dvitest\(\) used as a pool/)
  })
  it('the plugin form, a file and DVITEST_TARGET naming its target: here, silently, the machine never tried', async () => {
    const m = machine()
    const r = await runRemote(freshRemote({ targets: 0 }), { args: GREEN, env: { DVITEST_TARGETS_FILE: m.file, DVITEST_TARGET: 'box' } })
    expect(r.code, r.output).toBe(0)
    expect(said(r.output), r.output).toEqual([])
    expect(tried(m.log)).toBe(false)
    expect(r.globalSetup).toBe(1)
  })
  it('CONTROL: the opted-in project routes to the machine', async () => {
    const m = machine()
    const r = await runRemote(freshRemote({ targets: 0, opts: { machineTargets: true } }), { args: GREEN, env: { DVITEST_TARGETS_FILE: m.file, DVITEST_TARGET: 'box' } })
    expect(tried(m.log), r.output).toBe(true)
    expect(r.output).toMatch(/target "box" did not answer/)
    expect(r.code, r.output).toBe(0)
  })
})

describe('an opted-in project and its machine file', () => {
  it('a broken file and DVITEST_TARGET naming its target: here, with ONE line', async () => {
    const m = machine({}, '{ "targets": [ { "name": "box", ')
    const r = await runRemote(freshRemote({ targets: 0, opts: { machineTargets: true } }), { args: GREEN, env: { DVITEST_TARGETS_FILE: m.file, DVITEST_TARGET: 'box' } })
    expect(r.code, r.output).toBe(0)
    expect(said(r.output)).toEqual([`dvitest: the machine file ${m.file} is not used (it is not JSON) — no machine targets`])
    expect(tried(m.log)).toBe(false)
  })
  it('a project with its own targets, a broken file and a DVITEST_TARGET no target has: here, with ONE line, exit 0', async () => {
    const m = machine({}, '{ "targets": [ { "name": "box", ')
    const r = await runRemote(freshRemote({ opts: { machineTargets: true } }), { args: GREEN, env: { DVITEST_TARGETS_FILE: m.file, DVITEST_TARGET: 'box' } })
    expect(r.code, r.output).toBe(0)
    expect(said(r.output)).toEqual([`dvitest: the machine file ${m.file} is not used (it is not JSON) — no machine targets`])
    expect(r.calls).toEqual([])
    expect(tried(m.log)).toBe(false)
  })
  for (const [what, opts, file] of [
    ['no file', { machineTargets: true }, false],
    ['no opt-in (a broken file is not read)', {}, true],
  ] as const) {
    it(`CONTROL: the same name with ${what} fails the run, as in 0.2.1`, async () => {
      const env: Record<string, string> = { DVITEST_TARGET: 'box', DVITEST_TARGETS_FILE: file ? machine({}, '{ nope').file : join(tempDir(), 'none.json') }
      const r = await runRemote(freshRemote({ opts }), { args: GREEN, env })
      expect(r.code).not.toBe(0)
      expect(r.output).toMatch(/DVITEST_TARGET names "box", but the targets are: t1/)
      expect(r.calls).toEqual([])
    })
  }
  it("a name in both: the project's target is used, the file's dropped with one line", async () => {
    const m = machine({ name: 't1' })
    const r = await runRemote(freshRemote({ opts: { machineTargets: true } }), { args: GREEN, env: { DVITEST_TARGETS_FILE: m.file } })
    expect(r.calls, r.output).toEqual(['probe t1', 'run t1'])
    expect(tried(m.log)).toBe(false)
    expect(r.output.match(/dvitest: machine target "t1" in .* is not used — the project's config has a target of that name/g)).toHaveLength(1)
  })
  it('a paused file target named by DVITEST_TARGET: here, with one line', async () => {
    const m = machine({ paused: true })
    const r = await runRemote(freshRemote({ targets: 0, opts: { machineTargets: true } }), { args: GREEN, env: { DVITEST_TARGETS_FILE: m.file, DVITEST_TARGET: 'box' } })
    expect(r.code, r.output).toBe(0)
    expect(said(r.output)).toEqual(['dvitest: this run stays here — target "box" is paused'])
    expect(tried(m.log)).toBe(false)
  })
})
