// Pins `dvitest targets`: it prints the machine file's path and each target (transport, host,
// traits, maxFiles, paused), exit 0; no file -> says none, exit 0; no place for a file -> says so,
// exit 0; a broken file (bad JSON; traits that is a number or a string) -> says why, exit 1, and
// never throws; extra words -> the usage, exit 2.
import { spawnSync } from 'node:child_process'
import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cleanupFixtures, REPO, tempDir } from './support/fixture.js'

afterAll(cleanupFixtures)

const BIN = join(REPO, 'dist', 'bin', 'dvitest.js')

function machineFile(content: string): string {
  const f = join(tempDir(), 'targets.json')
  writeFileSync(f, content)
  chmodSync(f, 0o600)
  return f
}
const TWO = JSON.stringify({
  targets: [
    { name: 'box', transport: 'ssh', host: 'example-host', traits: ['linux', 'x64'], maxFiles: 10 },
    { name: 'other', transport: 'rtest', host: 'example-host-2', traits: ['darwin'], paused: true },
  ],
})
const cli = (args: string[], env: Record<string, string>) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } })

describe('dvitest targets', () => {
  it("prints the file's path and each target", () => {
    const f = machineFile(TWO)
    const r = cli(['targets'], { DVITEST_TARGETS_FILE: f })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe(
      [`machine file: ${f}`, '  box: ssh to example-host, traits linux, x64, maxFiles 10', '  other: rtest to example-host-2, traits darwin, maxFiles any, paused', ''].join('\n'),
    )
  })
  it('no file: says so, exit 0', () => {
    const f = join(tempDir(), 'none.json')
    const r = cli(['targets'], { DVITEST_TARGETS_FILE: f })
    expect(r.status).toBe(0)
    expect(r.stdout).toBe(`machine file: ${f} (not there: no machine targets)\n`)
  })
  it('no place for a file (no HOME): says so, exit 0', () => {
    const r = cli(['targets'], {})
    expect(r.status).toBe(0)
    expect(r.stdout).toBe('no machine file: no HOME and no XDG_CONFIG_HOME\n')
  })
  it('a broken file: says why, exit 1', () => {
    const f = machineFile('{ nope')
    const r = cli(['targets'], { DVITEST_TARGETS_FILE: f })
    expect(r.status).toBe(1)
    expect(r.stdout).toBe(`machine file: ${f} is not used (it is not JSON) — no machine targets\n`)
  })
  for (const traits of [5, 'darwin-ish']) {
    it(`a target whose traits is ${JSON.stringify(traits)}: says why, exit 1, no throw`, () => {
      const f = machineFile(JSON.stringify({ targets: [{ name: 'box', transport: 'ssh', host: 'example-host', traits }] }))
      const r = cli(['targets'], { DVITEST_TARGETS_FILE: f })
      expect(r.stderr).toBe('')
      expect(r.status).toBe(1)
      expect(r.stdout).toBe(`machine file: ${f} is not used (target "box": traits must be a list of words) — no machine targets\n`)
    })
  }
  it('extra words: the usage, exit 2', () => {
    const r = cli(['targets', 'x'], {})
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('dvitest targets')
  })
})
