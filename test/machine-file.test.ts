// Pins THE MACHINE FILE (`DVITEST_TARGETS_FILE`, else `$XDG_CONFIG_HOME/dvitest/targets.json`,
// else `~/.config/dvitest/targets.json`): which machines this computer may send runs to.
// - Its path, and no path with no HOME and no XDG_CONFIG_HOME.
// - No file -> no targets, no problem; a file -> its targets (a paused one too: the route leaves
//   it out).
// - A BROKEN file -> no targets and one reason, each rule its own cell: bad JSON, an unknown key
//   (top level, and a project option such as `install` on a target), a bad value, a transport that
//   is not rtest or ssh, a duplicate name, a credential-like env name, `dir` in the queue folder,
//   bad ssh words, a file not owned by the user, a world-writable file, a group-writable file
//   whose group is not the user's primary group, a FIFO with no writer (it never blocks the read:
//   needs a build, it reads dist/), and each target key with a value of another type
//   (traits not a list of words; dir, gitDir, rtest not a string; history not a boolean; env not an
//   object, or a value that is not a string); CONTROL: 0600, and 0664 with the user's own group
//   (also in a folder of another group: macOS gives a new file its folder's group; SKIPPED, not
//   passed, when the user has no other group), are read, and so is every key with a value of its
//   type.
// - THE MERGE (mergeMachineTargets): a project without `machineTargets: true` gets nothing from the
//   file and no line; with it the file's targets come after the project's; a name in both keeps
//   the project's and drops the file's with one line; a broken file gives none and ONE line that
//   names the file and why (also when asked twice).
// - THE `./targets` EXPORT reads the file with NO vitest import: in a child where `vitest` cannot
//   be resolved it imports; CONTROL: the main entry fails there with module-not-found.
// - T1 (step 4) `targetStates()` from the `./targets` export agrees with the route's own park check
//   (`parkedUntil` under `parkKey`, the one construction) for the same target and cache; CONTROL: a
//   target of the same name on another host is not parked.
import { spawnSync } from 'node:child_process'
import { chmodSync, chownSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { machineFilePath, mergeMachineTargets, readMachineFile } from '../src/remote/machine.js'
import { park, parkedUntil, parkKey } from '../src/remote/health.js'
import { targetStates } from '../src/targets.js'
import type { Target } from '../src/remote/types.js'
import { cleanupFixtures, REPO, tempDir } from './support/fixture.js'

afterAll(cleanupFixtures)

const BOX = { name: 'box', transport: 'ssh', host: 'example-host', traits: ['linux'], maxFiles: 10 }

/** A machine file with this content (an object is written as JSON), mode 0600 unless given, in
 *  `dir` (a new temp folder unless given), with the user's primary group whatever the folder's. */
function file(content: unknown, mode = 0o600, dir = tempDir()): string {
  const f = join(dir, 'targets.json')
  writeFileSync(f, typeof content === 'string' ? content : JSON.stringify(content))
  chownSync(f, -1, userInfo().gid)
  chmodSync(f, mode)
  return f
}

/** One of the user's groups other than the primary one, or undefined when the user has no other
 *  group (the cell that needs one is then skipped, never passed). */
const OTHER_GID = (process.getgroups?.() ?? []).find((g) => g !== userInfo().gid)

/** A temp folder whose group is `gid` (setgid, so a new file takes it on Linux as macOS does). A
 *  new file takes its folder's group on macOS (a temp folder under /tmp is `wheel`), whatever the
 *  user's. */
function foreignGroupDir(gid: number): { dir: string; gid: number } {
  const dir = tempDir()
  chownSync(dir, -1, gid)
  chmodSync(dir, 0o2700)
  return { dir, gid }
}
const read = (f: string, owner?: { uid: number; gid: number }) => readMachineFile({ DVITEST_TARGETS_FILE: f }, owner)

describe('the path', () => {
  it('DVITEST_TARGETS_FILE, else XDG_CONFIG_HOME/dvitest/targets.json, else ~/.config/dvitest/targets.json', () => {
    expect(machineFilePath({ DVITEST_TARGETS_FILE: '/f.json', XDG_CONFIG_HOME: '/x', HOME: '/h' })).toBe('/f.json')
    expect(machineFilePath({ XDG_CONFIG_HOME: '/x', HOME: '/h' })).toBe('/x/dvitest/targets.json')
    expect(machineFilePath({ HOME: '/h' })).toBe('/h/.config/dvitest/targets.json')
  })
  it('a relative XDG_CONFIG_HOME is not used; no HOME and no XDG_CONFIG_HOME: no path, no targets', () => {
    expect(machineFilePath({ XDG_CONFIG_HOME: 'rel', HOME: '/h' })).toBe('/h/.config/dvitest/targets.json')
    expect(machineFilePath({})).toBeNull()
    expect(readMachineFile({})).toEqual({ path: null, targets: [], problem: null })
  })
})

describe('a file and its targets', () => {
  it('no file -> no targets, no problem', () => {
    const f = join(tempDir(), 'none.json')
    expect(read(f)).toEqual({ path: f, targets: [], problem: null })
  })
  it('a file -> its targets, a paused one too', () => {
    const f = file({ targets: [BOX, { ...BOX, name: 'other', paused: true }] })
    const r = read(f)
    expect(r.problem).toBeNull()
    expect(r.targets.map((t) => [t.name, t.maxFiles, t.paused])).toEqual([
      ['box', 10, undefined],
      ['other', 10, true],
    ])
  })
})

describe('a broken file: no targets, one reason', () => {
  const cases: [string, unknown, RegExp][] = [
    ['bad JSON', '{ "targets": [', /not JSON/],
    ['an unknown top-level key', { targets: [BOX], route: 'auto' }, /unknown key "route"/],
    ['a project option on a target', { targets: [{ ...BOX, install: 'npm ci' }] }, /target "box": unknown key "install"/],
    ['targets that is not a list', { targets: BOX }, /targets must be a list/],
    ['a bad value', { targets: [{ ...BOX, maxFiles: 0 }] }, /target "box": maxFiles/],
    ['a transport that is not rtest or ssh', { targets: [{ ...BOX, transport: 'ftp' }] }, /transport "ftp" is not rtest or ssh/],
    ['a duplicate name', { targets: [BOX, BOX] }, /two targets are named "box"/],
    ['a credential-like env name', { targets: [{ ...BOX, env: { API_TOKEN: 'x' } }] }, /"API_TOKEN" looks like a credential/],
    ['dir in the queue folder', { targets: [{ ...BOX, dir: '~/.dvitest/queue/runs' }] }, /dir is inside the target's queue folder/],
    ['bad ssh words', { targets: [{ ...BOX, ssh: ['ssh', '-J', 'jump'] }] }, /sets -J/],
    ['traits that is not a list (a number)', { targets: [{ ...BOX, traits: 5 }] }, /target "box": traits must be a list of words/],
    ['traits that is not a list (a string)', { targets: [{ ...BOX, traits: 'darwin-ish' }] }, /target "box": traits must be a list of words/],
    ['traits with a word that is not a string', { targets: [{ ...BOX, traits: ['linux', 5] }] }, /target "box": traits must be a list of words/],
    ['dir that is not a string', { targets: [{ ...BOX, dir: 5 }] }, /target "box": dir must be a folder/],
    ['gitDir that is not a string', { targets: [{ ...BOX, gitDir: [] }] }, /target "box": gitDir must be a folder/],
    ['rtest that is not a string', { targets: [{ ...BOX, rtest: 7 }] }, /target "box": rtest must be a program/],
    ['history that is not true or false', { targets: [{ ...BOX, history: 'yes' }] }, /target "box": history must be true or false/],
    ['env that is not an object', { targets: [{ ...BOX, env: ['A'] }] }, /target "box": env must be an object/],
    ['an env value that is not a string', { targets: [{ ...BOX, env: { A: 5 } }] }, /target "box" env: "A" must have a string value/],
  ]
  for (const [what, content, why] of cases) {
    it(what, () => {
      const r = read(file(content))
      expect(r.targets).toEqual([])
      expect(r.problem).toMatch(why)
      // one line: the reason goes into the one line the run prints
      expect(r.problem).not.toMatch(/\n/)
    })
  }
  it('CONTROL: every key with a value of its type is read', () => {
    const t = { ...BOX, traits: ['linux', 'x64'], dir: '~/runs', gitDir: '~/git', rtest: 'rtest', history: false, env: { A: 'x' } }
    const r = read(file({ targets: [t] }))
    expect(r.problem).toBeNull()
    expect(r.targets).toEqual([t])
  })
  const me = { uid: process.getuid!(), gid: userInfo().gid }
  it('a file not owned by the user', () => {
    const r = read(file({ targets: [BOX] }), { ...me, uid: me.uid + 1 })
    expect(r.targets).toEqual([])
    expect(r.problem).toMatch(/not owned by you/)
  })
  it('a world-writable file', () => {
    const r = read(file({ targets: [BOX] }, 0o602))
    expect(r.targets).toEqual([])
    expect(r.problem).toMatch(/writable by others/)
  })
  it("a group-writable file whose group is not the user's primary group", () => {
    const r = read(file({ targets: [BOX] }, 0o660), { ...me, gid: me.gid + 1 })
    expect(r.targets).toEqual([])
    expect(r.problem).toMatch(/writable by its group/)
  })
  it("CONTROL: 0600, and 0664 with the user's own group, are read", () => {
    expect(read(file({ targets: [BOX] }), me).targets).toHaveLength(1)
    expect(read(file({ targets: [BOX] }, 0o664), me).targets).toHaveLength(1)
  })
  it('a machine file that is a FIFO with no writer never blocks: the read returns at once and says it is not a file', () => {
    const f = join(tempDir(), 'targets.json')
    spawnSync('mkfifo', [f])
    const code = `const m = await import(${JSON.stringify(pathToFileURL(join(REPO, 'dist', 'src', 'remote', 'machine.js')).href)}); process.stdout.write(JSON.stringify(m.readMachineFile(process.env)))`
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 30_000, env: { PATH: process.env.PATH, DVITEST_TARGETS_FILE: f } })
    expect(r.signal, 'it did not block on the FIFO').toBeNull()
    expect(r.status, r.stderr).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({ path: f, targets: [], problem: 'it is not a file' })
  })
  it.skipIf(OTHER_GID === undefined)("CONTROL: 0664 with the user's own group is read whatever its folder's group", () => {
    const g = foreignGroupDir(OTHER_GID!)
    const f = file({ targets: [BOX] }, 0o664, g.dir)
    // the folder's group was the file's until file() gave it the user's own
    expect(statSync(g.dir).gid).toBe(g.gid)
    expect(statSync(f).gid).toBe(userInfo().gid)
    const r = read(f, me)
    expect(r.problem).toBeNull()
    expect(r.targets).toHaveLength(1)
  })
})

describe('the merge: only a project that opts in', () => {
  const T1: Target = { name: 't1', transport: 'ssh', host: 'example-host-1' }
  const env = (f: string) => ({ DVITEST_TARGETS_FILE: f })
  it('no machineTargets: the file is not read, the options are the same object, no line', () => {
    const lines: string[] = []
    const opts = { targets: [T1] }
    // a BROKEN file: one that is read says so
    const m = mergeMachineTargets(opts, env(file('{ nope')), (l) => lines.push(l))
    expect(m.opts).toBe(opts)
    expect(m.machineFile).toBeNull()
    expect(lines).toEqual([])
  })
  it("machineTargets: true: the file's targets come after the project's", () => {
    const f = file({ targets: [BOX] })
    const m = mergeMachineTargets({ machineTargets: true, targets: [T1] }, env(f), () => {})
    expect(m.opts.targets!.map((t) => t.name)).toEqual(['t1', 'box'])
    expect(m.machineFile).toBe(f)
    expect([...m.fromMachine]).toEqual(['box'])
  })
  it("a name in both: the project's wins, the file's is dropped with one line", () => {
    const lines: string[] = []
    const f = file({ targets: [{ ...BOX, name: 't1' }] })
    const m = mergeMachineTargets({ machineTargets: true, targets: [T1] }, env(f), (l) => lines.push(l))
    expect(m.opts.targets).toEqual([T1])
    expect(lines).toEqual([`dvitest: machine target "t1" in ${f} is not used — the project's config has a target of that name`])
  })
  it('a broken file: no machine targets, ONE line naming the file and why, also when asked twice', () => {
    const lines: string[] = []
    const f = file('{ nope')
    for (let i = 0; i < 2; i++) {
      const m = mergeMachineTargets({ machineTargets: true, targets: [T1] }, env(f), (l) => lines.push(l))
      expect(m.opts.targets).toEqual([T1])
    }
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(new RegExp(`^dvitest: the machine file ${f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} is not used \\(.*not JSON.*\\) — no machine targets$`))
  })
})

describe('the ./targets export loads no vitest', () => {
  const dir = tempDir()
  writeFileSync(
    join(dir, 'hooks.mjs'),
    "export async function resolve(spec, ctx, next) {\n  if (spec === 'vitest' || spec.startsWith('vitest/')) { const e = new Error(`Cannot find module '${spec}'`); e.code = 'ERR_MODULE_NOT_FOUND'; throw e }\n  return next(spec, ctx)\n}\n",
  )
  writeFileSync(join(dir, 'register.mjs'), "import { register } from 'node:module'\nregister('./hooks.mjs', import.meta.url)\n")
  const load = (entry: string) =>
    spawnSync(process.execPath, ['--import', pathToFileURL(join(dir, 'register.mjs')).href, '--input-type=module', '-e', `const m = await import(${JSON.stringify(pathToFileURL(entry).href)}); console.log(typeof m.readMachineFile)`], { encoding: 'utf8', env: { PATH: process.env.PATH, DVITEST_TARGETS_FILE: join(dir, 'none.json') } })
  it('the package exports ./targets', () => {
    const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'))
    expect(pkg.exports['./targets']).toEqual({ types: './dist/src/targets.d.ts', default: './dist/src/targets.js' })
  })
  it('./targets imports where vitest cannot be resolved', () => {
    const r = load(join(REPO, 'dist', 'src', 'targets.js'))
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout.trim()).toBe('function')
  })
  it('CONTROL: the main entry fails there with module-not-found', () => {
    const r = load(join(REPO, 'dist', 'src', 'index.js'))
    expect(r.status).not.toBe(0)
    expect(r.stderr).toMatch(/ERR_MODULE_NOT_FOUND|Cannot find module 'vitest/)
  })
})

describe('T1: targetStates agrees with the route', () => {
  it("a parked target reads parked until the route's own time; CONTROL another host of the same name is not", () => {
    const c = tempDir()
    const now = Date.now()
    const box: Target = { name: 'box', transport: 'ssh', host: 'example-host' }
    const moved: Target = { name: 'box', transport: 'ssh', host: 'example-host-2' }
    park(c, parkKey(box), now + 60_000)
    const env = { DVITEST_CACHE_DIR: c }
    expect(targetStates([box], env, now)).toEqual([{ name: 'box', paused: false, park: { until: parkedUntil(c, parkKey(box), now) }, health: 'unknown' }])
    expect(parkedUntil(c, parkKey(moved), now)).toBeNull()
    expect(targetStates([moved, { ...box, paused: true }], env, now)).toEqual([
      { name: 'box', paused: false, park: null, health: 'unknown' },
      { name: 'box', paused: true, park: { until: now + 60_000 }, health: 'unknown' },
    ])
  })
})
