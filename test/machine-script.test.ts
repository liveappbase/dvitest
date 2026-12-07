// Pins what a target run gets from a project's `targetEnv` and `pathPrepend`, by RUNNING the built
// target script with bash in a temp tree:
// - pathPrepend is ONE line after the allowlist exports and before the preflight and the install:
//   an install that needs a program found only in a pathPrepend folder passes (CONTROL: without
//   the entry it is not ready); a `~/<rel>` entry is the target's HOME, a `<rel>` entry the top of
//   the sent tree, and no `~` is ever written (read by a child that is not a shell).
// - A machine's own `Target.env.PATH` (the e2e harness's shape) is exported first; pathPrepend
//   prepends to it: the child's PATH starts with exactly `<home>/a:<T>/b:/x:`. MUTANT named in the
//   plan: the pathPrepend line before the env exports gives a PATH that starts with `/x:`.
// - HOME unset or empty on the target with a `~/` entry: not ready (125); CONTROL: HOME set runs.
// - targetEnv: its fixed value reaches the target; a machine's value of the same name wins; a `$`
//   in a value stays literal (as a 0.2.1 Target.env value).
// - checkRemoteOptions: PATH or HOME in `env` or in `targetEnv` is refused, naming the option; a
//   credential-like targetEnv name is refused; a bad pathPrepend entry is refused; CONTROL: the e2e
//   harness target shape (Target.env.PATH) passes and routes.
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { checkRemoteOptions, targetEnv } from '../src/remote/config.js'
import { chooseRoute } from '../src/remote/route.js'
import { targetScript, type ScriptParts } from '../src/remote/script.js'
import type { RemoteOptions, Target } from '../src/remote/types.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'

afterAll(cleanupFixtures)

/** The PATH a real tool run needs here (the e2e harness's own, test/support/targets.ts). */
const TOOLS = `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`

/** Run the target script in a fresh tree, as the target would; the command writes what a node
 *  child (not a shell) reads from its environment into `out`. */
function runScript(p: Partial<ScriptParts>, env: Record<string, string | undefined>, read = 'process.env.PATH'): { code: number | null; got: string | null; top: string; err: string } {
  const top = join(tempDir(), 'tree')
  mkdirSync(top)
  const out = join(dirname(top), 'got')
  const script = targetScript({
    run: 'r',
    up: '.',
    history: null,
    requires: {},
    install: undefined,
    env: [],
    localTop: '/nowhere',
    command: ['node', '-e', `require('fs').writeFileSync(process.argv[1], String(${read}))`, out],
    ...p,
  })
  const childEnv: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) if (v !== undefined) childEnv[k] = v
  const r = spawnSync('bash', ['-c', script], { cwd: top, env: childEnv, encoding: 'utf8' })
  return { code: r.status, got: existsSync(out) ? readFileSync(out, 'utf8') : null, top, err: r.stderr }
}

describe('pathPrepend: one line, before the preflight and the install', () => {
  /** A tree with a program the install needs in `tools/`, found only through pathPrepend. */
  const withStub = (pathPrepend: string[] | undefined) => {
    const parts: Partial<ScriptParts> = { install: 'command -v dvt-stub-tool >/dev/null', ...(pathPrepend === undefined ? {} : { pathPrepend }) }
    const top = join(tempDir(), 'tree')
    mkdirSync(join(top, 'tools'), { recursive: true })
    writeFileSync(join(top, 'tools', 'dvt-stub-tool'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(top, 'tools', 'dvt-stub-tool'), 0o755)
    const script = targetScript({ run: 'r', up: '.', history: null, requires: { tools: ['dvt-stub-tool'] }, install: undefined, env: [], localTop: '/nowhere', command: ['true'], ...parts })
    return spawnSync('bash', ['-c', script], { cwd: top, env: { PATH: TOOLS, HOME: tempDir() }, encoding: 'utf8' })
  }
  it('an install (and a required tool) found only in a pathPrepend folder passes', () => {
    const r = withStub(['tools'])
    expect(r.status, r.stderr).toBe(0)
  })
  it('CONTROL: without the entry the target is not ready', () => {
    const r = withStub(undefined)
    expect(r.status).toBe(125)
    expect(r.stderr).toMatch(/dvitest: target not ready: dvt-stub-tool is not on the PATH/)
  })
  it("a ~/ entry is the target's HOME, expanded by the shell: no ~ is ever written", () => {
    const home = tempDir()
    const r = runScript({ pathPrepend: ['~/a/bin'] }, { PATH: TOOLS, HOME: home })
    expect(r.code, r.err).toBe(0)
    expect(r.got!.startsWith(`${home}/a/bin:`)).toBe(true)
    expect(r.got).not.toContain('~')
    // and the script itself writes none: its PATH line is "$HOME"/'a/bin'
    const script = targetScript({ run: 'r', up: '.', history: null, requires: {}, install: undefined, env: [], localTop: '/nowhere', command: ['true'], pathPrepend: ['~/a/bin'] })
    const line = script.split('\n').find((l) => l.startsWith('export PATH='))!
    expect(line).toBe(`export PATH="$HOME"/'a/bin':"$PATH"`)
  })
})

describe("a machine's own PATH is exported first, and pathPrepend prepends to it", () => {
  it('the child reads a PATH that starts with exactly <home>/a:<T>/b:/x:', () => {
    const home = tempDir()
    const r = runScript({ env: [['PATH', `/x:${TOOLS}`]], pathPrepend: ['~/a', 'b'] }, { PATH: TOOLS, HOME: home })
    expect(r.code, r.err).toBe(0)
    expect(r.got!.startsWith(`${home}/a:${r.top}/b:/x:`), r.got!).toBe(true)
  })
})

describe('HOME on the target', () => {
  for (const [what, home] of [['unset', undefined], ['empty', '']] as const) {
    it(`HOME ${what}, a ~/ entry: not ready (125)`, () => {
      const r = runScript({ pathPrepend: ['~/a'] }, { PATH: TOOLS, HOME: home })
      expect(r.code).toBe(125)
      expect(r.err).toMatch(/dvitest: target not ready: HOME is not set/)
    })
  }
  it('CONTROL: HOME set: the run runs', () => {
    expect(runScript({ pathPrepend: ['~/a'] }, { PATH: TOOLS, HOME: tempDir() }).code).toBe(0)
  })
})

describe('targetEnv: a project value for every target', () => {
  const t: Target = { name: 'box', transport: 'ssh', host: 'example-host', env: { SHARED: 'machine', DOLLAR: 'a$HOME b' } }
  it('its value reaches the target', () => {
    const o: RemoteOptions = { targetEnv: { GATE_SLOTS: '1' } }
    const r = runScript({ env: targetEnv(o, t, {}) }, { PATH: TOOLS, HOME: tempDir() }, 'process.env.GATE_SLOTS')
    expect(r.got).toBe('1')
  })
  it("a machine's value of the same name wins", () => {
    expect(new Map(targetEnv({ targetEnv: { SHARED: 'project' } }, t, {})).get('SHARED')).toBe('machine')
  })
  it('a $ in a value stays literal (a 0.2.1 Target.env value, and a targetEnv value)', () => {
    const o: RemoteOptions = { targetEnv: { P_DOLLAR: '$PATH' } }
    const env = targetEnv(o, t, {})
    expect(runScript({ env }, { PATH: TOOLS, HOME: tempDir() }, 'process.env.DOLLAR').got).toBe('a$HOME b')
    expect(runScript({ env }, { PATH: TOOLS, HOME: tempDir() }, 'process.env.P_DOLLAR').got).toBe('$PATH')
  })
})

describe('checkRemoteOptions: HOME and PATH stay the target own', () => {
  for (const name of ['PATH', 'HOME']) {
    it(`${name} in env is refused, naming the option`, () => {
      expect(() => checkRemoteOptions({ env: [name] })).toThrow(new RegExp(`env: "${name}"`))
    })
    it(`${name} in targetEnv is refused, naming the option`, () => {
      expect(() => checkRemoteOptions({ targetEnv: { [name]: '/x' } })).toThrow(new RegExp(`targetEnv: "${name}"`))
    })
  }
  it('a credential-like targetEnv name is refused', () => {
    expect(() => checkRemoteOptions({ targetEnv: { API_TOKEN: 'x' } })).toThrow(/targetEnv: "API_TOKEN" looks like a credential/)
  })
  it('a targetEnv value that is not a string is refused', () => {
    expect(() => checkRemoteOptions({ targetEnv: { N: 1 as unknown as string } })).toThrow(/targetEnv: "N"/)
  })
  for (const bad of ['/abs/bin', '', '~', '~other/bin', 'a:b', 'a\nb']) {
    it(`pathPrepend ${JSON.stringify(bad)} is refused`, () => {
      expect(() => checkRemoteOptions({ pathPrepend: [bad] })).toThrow(/pathPrepend/)
    })
  }
  it('CONTROL: pathPrepend ~/a and b/c pass', () => {
    expect(() => checkRemoteOptions({ pathPrepend: ['~/a', 'b/c'], targetEnv: { GATE_SLOTS: '1' } })).not.toThrow()
  })
  it("CONTROL: the e2e harness's target shape (its own PATH in Target.env) passes and routes", async () => {
    const box: Target = {
      name: 'box',
      transport: 'ssh',
      host: 'runner@127.0.0.1',
      ssh: ['ssh', '-p', '2222', '-i', '/k/id', '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'LogLevel=ERROR', '-o', 'IdentitiesOnly=yes'],
      traits: [process.platform],
      dir: '/d/runs',
      gitDir: '/d/git/p.git',
      env: { PATH: TOOLS, DVITEST_QUEUE_DIR: '/d/queue', DVITEST_CACHE_DIR: '/d/cache' },
    }
    const o: RemoteOptions = { targets: [box] }
    expect(() => checkRemoteOptions(o)).not.toThrow()
    const shape = { watch: false, ui: false, update: false, coverage: false, mergeReports: false, standalone: false, browser: false, blobReporter: false, command: 'run' }
    const c = await chooseRoute(o, shape, { env: { DVITEST_TARGET: 'box' }, localTraits: [], localSlotFree: async () => true, isParked: () => false })
    expect(c).toMatchObject({ kind: 'remote', targets: [{ name: 'box' }] })
  })
})
