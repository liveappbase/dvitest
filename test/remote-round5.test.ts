// Pins REVIEW ROUND 5 of remote runs, at function level and in real vitest runs of the basic fixture
// sent to the fake target (test/support/local-transport.mjs). What real targets add is in
// remote-e2e (the folder modes there, and the ssh options against a frozen target).
// - FOLDER MODES (1): under umask 022 every folder dvitest makes is private (no group or other bit):
//   here, while a run is away, everything under the cache folder (the stage, the history store, the
//   known-string cache) and the temp folders; the result folder the report is read into; and on a
//   target (the ssh transport with a fake ssh that runs here) the runs folder, the run folder and
//   what the target script makes in it (`.git`, `.dvitest-run`), and the history repository with
//   every folder a push adds. CONTROLS: the files still arrive on the target; the walk finds a
//   folder a plain mkdir made.
// - SELECTION FROM THIS CHECKOUT (2): `--changed` (also `--changed=HEAD`) and `--last-failed` pick
//   their files from this checkout's state, which the target does not have: such a run stays here
//   with one line, and an edited failing test makes it RED. CONTROL: a plain run of the same file
//   goes to the target, and is RED there.
// - A TRANSPORT THAT THROWS (3): before the run started, the run moves to the next target with one
//   line; after it started, the run is RED, names the target, and no other target is called.
// - THE TRANSPORT'S EXIT STATUS (4): a whole report with exit code 0 is RED when the transport
//   ended with 255 (the connection failed: the target is parked too), 124 (it timed out), or any
//   other non-zero status. CONTROLS: transport 0 with exit code 0 is green; a failing run (exit 1,
//   transport 1) gives its own verdict.
// - THE PARK FILE (5): two projects whose targets have the same name and different hosts park
//   independently, and a target whose host changed under the same name is not parked. CONTROL: the
//   same name and the same host is parked.
// - A DETACHED HEAD (6) stays detached on the target, at the snapshot. CONTROL: a branch keeps its
//   name.
// - THE SSH OPTIONS (7) come before the user's own words, so a user's `ServerAliveInterval=0` or
//   `ControlPath` cannot override them (OpenSSH takes the first value): `ssh -G` shows the result.
// - JSON PATHS (8): a checkout path holding `"` or a backslash gives a report that parses and names
//   the local path; a target path holding `"` is rewritten too.
// - SHA-256 (9): a sha256 checkout's history goes to the target, which works in the same format;
//   a target repository of the other format is made again. CONTROL: a sha1 checkout still goes.
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readResult } from '../src/remote/result.js'
import { remoteRun, type RemoteDeps, type RemoteInput } from '../src/remote/run.js'
import { targetScript } from '../src/remote/script.js'
import { sshLine, sshTransport } from '../src/remote/transports.js'
import type { Target, Transport, TransportRun } from '../src/remote/types.js'
import { fakeSsh, withFakeEnv } from './support/fake-tools.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'
import { waitFor } from './support/queue.js'
import { freshRemote, git, runRemote, startRemote, writeRemoteConfig } from './support/remote.js'
import { BLOB, NO_MODULES, RUN, tarOf } from './support/tar.js'

let umask = 0
beforeAll(() => {
  // the folder modes are measured under the umask most machines have
  umask = process.umask(0o022)
})
afterAll(() => {
  process.umask(umask)
  cleanupFixtures()
})

const FAKE_SSH = fakeSsh()
const VERSION = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'node_modules', 'vitest', 'package.json'), 'utf8')).version as string
const goodBlob = () => JSON.stringify([['1', '2', '3', null, 1, '4'], VERSION, [], [], {}])

/** Every folder under `root` (itself included) that a group or other user can read, write or
 *  enter; a link is not followed, `node_modules` (the project's install) is not walked. Also
 *  returns how many folders it saw. */
function openFolders(root: string): { open: string[]; seen: string[] } {
  const open: string[] = []
  const seen: string[] = []
  const walk = (p: string) => {
    const st = lstatSync(p)
    if (!st.isDirectory()) return
    seen.push(p)
    if ((st.mode & 0o077) !== 0) open.push(`${p} ${(st.mode & 0o777).toString(8)}`)
    for (const n of readdirSync(p)) if (n !== 'node_modules') walk(join(p, n))
  }
  if (existsSync(root)) walk(root)
  return { open, seen }
}

describe('round 5, 1: every folder dvitest makes is private', () => {
  it('CONTROL: the walk finds a folder a plain mkdir made under this umask', () => {
    const d = tempDir()
    mkdirSync(join(d, 'plain', 'inner'), { recursive: true })
    expect(openFolders(join(d, 'plain')).open).toHaveLength(2)
  })

  it('here, while a run is away: the cache folder (stage, store, known strings) and the temp folders; CONTROL: the files arrive on the target', async () => {
    const dir = freshRemote()
    mkdirSync(join(dir, 'tmp'))
    const pids = join(dir, 'target-pids')
    const go = join(dir, 'target-go')
    writeFileSync(
      join(dir, 'tests', 'wait.test.mjs'),
      `import { appendFileSync, existsSync } from 'node:fs'
import { it } from 'vitest'
it('waits until it is let go', async () => {
  appendFileSync(process.env.DVT_PIDS, process.pid + '\\n')
  for (let i = 0; i < 600 && !existsSync(process.env.DVT_GO); i++) await new Promise((r) => setTimeout(r, 100))
}, 120_000)
`,
    )
    mkdirSync(join(dir, 'tests', 'deep', 'er'), { recursive: true })
    writeFileSync(join(dir, 'tests', 'deep', 'er', 'data.txt'), 'arrives\n')
    writeRemoteConfig(dir, { target: { env: { DVT_PIDS: pids, DVT_GO: go } } })
    const s = startRemote(dir, { args: ['tests/wait.test.mjs'], env: { TMPDIR: join(dir, 'tmp'), DVT_FAKE_KEEP: '1' }, timeoutMs: 90_000 })
    await waitFor(() => existsSync(pids) && readFileSync(pids, 'utf8').trim() !== '', 60_000, 'the test on the target')
    const cache = openFolders(join(dir, 'target-cache'))
    const temp = readdirSync(join(dir, 'tmp'))
      .filter((n) => n.startsWith('dvitest-'))
      .map((n) => openFolders(join(dir, 'tmp', n)))
    writeFileSync(go, '')
    const r = await s.done
    expect(r.code, r.output).toBe(0)
    expect(r.output).toContain('to target "t1"')
    // the walk saw what a run makes: the stage with the staged tree, and the history store
    expect(cache.seen.some((p) => /[\\/]stage[\\/].*[\\/]tests[\\/]deep[\\/]er$/.test(p)), cache.seen.join('\n')).toBe(true)
    expect(cache.seen.some((p) => /[\\/]history[\\/][^\\/]+\.git[\\/]objects$/.test(p)), cache.seen.join('\n')).toBe(true)
    expect(temp.length).toBeGreaterThan(0)
    expect([...cache.open, ...temp.flatMap((t) => t.open)]).toEqual([])
    // CONTROL: the files still arrive on the target
    const runs = readdirSync(join(dir, 'target-root')).filter((f) => f.startsWith('run-'))
    expect(runs).toHaveLength(1)
    expect(readFileSync(join(dir, 'target-root', runs[0]!, basename(dir), 'tests', 'deep', 'er', 'data.txt'), 'utf8')).toBe('arrives\n')
  })

  it('the folder the report is read into', () => {
    const into = tempDir()
    const r = readResult(tarOf({ [BLOB]: goodBlob(), rc: '0\n', top: '/target/top', modules: NO_MODULES }), into, VERSION, '/local/top', RUN)
    expect(r).toMatchObject({ ok: true })
    expect(openFolders(into).open.filter((p) => p.includes('blob'))).toEqual([])
  })

  it('on a target (ssh transport): the runs folder, the run folder and what the script makes in it, and the history repository after a push', async () => {
    const home = tempDir()
    const out = join(home, 'walk.json')
    const top = tempDir()
    git(top, 'init', '-q')
    writeFileSync(join(top, 'notes.txt'), 'n\n')
    git(top, 'add', '.')
    git(top, 'commit', '-q', '-m', 'h')
    const head = git(top, 'rev-parse', 'HEAD').trim()
    const walk = `const fs=require('fs'),p=require('path');const open=[],seen=[];const w=(d)=>{const s=fs.lstatSync(d);if(!s.isDirectory())return;seen.push(d);if(s.mode&0o077)open.push(d+' '+(s.mode&0o777).toString(8));for(const n of fs.readdirSync(d))w(p.join(d,n))};w(p.join(process.env.HOME,'.dvitest'));w(p.join(process.env.HOME,'dv-runs'));fs.writeFileSync(${JSON.stringify(out)},JSON.stringify({open,seen}))`
    const run = `${Date.now()}-1-modes`
    const stage = tempDir()
    writeFileSync(join(stage, 'notes.txt'), 'n\n')
    const script = targetScript({ run, up: '.', history: { gitDir: '.dvitest/git/k.git', branch: 'main', head, base: null }, requires: {}, install: undefined, env: [], localTop: top, command: ['node', '-e', walk, '--'] })
    const r = await withEnv({ FAKE_HOME: home }, () =>
      sshTransport().run({
        target: { name: 'box', transport: 'ssh', host: 'h', ssh: [FAKE_SSH] },
        run,
        top,
        cwd: top,
        script,
        history: { head, base: null, repo: join(top, '.git') },
        gitDir: '.dvitest/git/k.git',
        signal: new AbortController().signal,
        onStderr: () => {},
        answerMs: 30_000,
        send: { dir: stage, files: ['notes.txt'] },
      } as TransportRun),
    )
    expect(r.code).toBe(0)
    const w = JSON.parse(readFileSync(out, 'utf8')) as { open: string[]; seen: string[] }
    // the walk saw the run folder's .git and .dvitest-run, and the history repository's objects
    // the tree is in the run folder under the top's own name, and the run's TMPDIR beside it
    expect(w.seen.some((p) => p.endsWith(`${run}/${basename(stage)}/.git`))).toBe(true)
    expect(w.seen.some((p) => p.endsWith(`${run}/${basename(stage)}/.dvitest-run/blob`))).toBe(true)
    expect(w.seen.some((p) => p.endsWith(`${run}/run-tmp`))).toBe(true)
    expect(w.seen.some((p) => /k\.git\/objects\/[0-9a-f]{2}$/.test(p))).toBe(true)
    expect(w.open).toEqual([])
  })
})

/** Run `fn` with these variables set in this process (the transports pass process.env on). */
async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  return withFakeEnv(vars, fn)
}

describe('round 5, 2: a selection made from this checkout stays here', () => {
  const FAILING = `\nit('edited here, and failing', () => { expect('edited').toBe('as committed') })\n`
  const edited = () => {
    const dir = freshRemote()
    const f = join(dir, 'tests', 'b.test.mjs')
    writeFileSync(f, readFileSync(f, 'utf8') + FAILING)
    return dir
  }

  for (const flag of ['--changed', '--changed=HEAD']) {
    it(`${flag} with an edited failing test: no transport call, one line, and the run is RED`, async () => {
      const dir = edited()
      const r = await runRemote(dir, { args: [flag, '--passWithNoTests'] })
      expect(r.calls).toEqual([])
      expect(r.output).toMatch(/dvitest: this run stays here — .*--changed/)
      expect(r.code, r.output).toBe(1)
      expect(r.output).toContain('edited here, and failing')
    })
  }

  it('--last-failed after a failing run here: no transport call, one line, and the run is RED', async () => {
    const dir = freshRemote()
    const first = await runRemote(dir, { args: ['tests/a.test.mjs'], env: { DVITEST_LOCAL: '1' } })
    expect(first.code).toBe(1)
    const r = await runRemote(dir, { args: ['--last-failed', '--passWithNoTests'] })
    expect(r.calls).toEqual([])
    expect(r.output).toMatch(/dvitest: this run stays here — .*--last-failed/)
    expect(r.code, r.output).toBe(1)
  })

  it('CONTROL: a plain run of the same edited file goes to the target, and is RED there', async () => {
    const dir = edited()
    const r = await runRemote(dir, { args: ['tests/b.test.mjs'] })
    expect(r.calls).toEqual(['probe t1', 'run t1'])
    expect(r.code, r.output).toBe(1)
    expect(r.output).toContain('edited here, and failing')
  })
})

// A fake transport for remoteRun: each target plays a part.
type Part = 'ok' | 'throw-before' | 'throw-after' | { code: number; rc: number }
function fake(parts: Record<string, Part>, log: string[]): Transport {
  return {
    name: 'fake',
    async probe() {},
    async run(r: TransportRun) {
      log.push(`run ${r.target.name}`)
      const p = parts[r.target.name] ?? 'ok'
      if (p === 'throw-before') throw new Error('spawn rtest ENOENT')
      r.onStderr(Buffer.from(`dvitest: started ${r.run}\n`))
      if (p === 'throw-after') throw new Error('the session broke')
      const { code, rc } = p === 'ok' ? { code: 0, rc: 0 } : p
      return { code, stdout: tarOf({ [BLOB]: goodBlob(), rc: `${rc}\n`, top: '/target/top', modules: NO_MODULES }) }
    },
  }
}
const A: Target = { name: 'a', transport: 'rtest', host: 'h-a' }
const B: Target = { name: 'b', transport: 'rtest', host: 'h-b' }
const input = (targets: Target[]): RemoteInput => ({
  opts: { targets, health: { answerMs: 100, parkMs: 60_000 } },
  targets,
  top: '/local/top',
  cwd: '/local/top',
  run: 'r1',
  script: () => 'true',
  // the fake reports list no test file, and neither does this
  expected: [],
  history: null,
  gitDir: () => '/g',
  localVersion: VERSION,
  into: tempDir(),
  send: { dir: '/local/stage', files: [] },
})
const deps = (t: Transport, o: { lines?: string[]; parkLog?: [string, number][] } = {}): RemoteDeps => ({
  out: (l) => o.lines?.push(l),
  stderr: () => {},
  transportFor: () => t,
  isParked: () => false,
  park: (n, until) => o.parkLog?.push([n, until]),
  now: () => 1000,
  signal: new AbortController().signal,
  ask: async () => ({ fields: {} }),
})

describe('round 5, 3: a transport that throws', () => {
  it('before the run started: the run moves to the next target, with one line naming the error', async () => {
    const log: string[] = []
    const lines: string[] = []
    const r = await remoteRun(input([A, B]), deps(fake({ a: 'throw-before', b: 'ok' }, log), { lines }))
    expect(r).toMatchObject({ kind: 'merged', target: 'b' })
    expect(log).toEqual(['run a', 'run b'])
    expect(lines.filter((l) => l.includes('"a"'))).toEqual([expect.stringMatching(/could not start the run .*spawn rtest ENOENT/)])
  })

  it('after the run started: RED, names the target and the error, and no other target is called', async () => {
    const log: string[] = []
    const r = await remoteRun(input([A, B]), deps(fake({ a: 'throw-after', b: 'ok' }, log)))
    expect(r).toMatchObject({ kind: 'red', target: 'a', why: expect.stringMatching(/the session broke/) })
    expect(log).toEqual(['run a'])
  })
})

describe("round 5, 4: the transport's exit status counts, also with a whole report", () => {
  it('transport 255 with a green report: RED, and the target is parked', async () => {
    const parkLog: [string, number][] = []
    const r = await remoteRun(input([A]), deps(fake({ a: { code: 255, rc: 0 } }, []), { parkLog }))
    expect(r).toMatchObject({ kind: 'red', target: 'a', why: expect.stringMatching(/connection/) })
    expect(parkLog).toEqual([['a', 1000 + 60_000]])
  })

  it('transport 124 with a green report: RED', async () => {
    const r = await remoteRun(input([A]), deps(fake({ a: { code: 124, rc: 0 } }, [])))
    expect(r).toMatchObject({ kind: 'red', target: 'a', why: expect.stringMatching(/timed out/) })
  })

  it('any other non-zero transport status with a green report: RED, naming the status', async () => {
    const r = await remoteRun(input([A]), deps(fake({ a: { code: 1, rc: 0 } }, [])))
    expect(r).toMatchObject({ kind: 'red', target: 'a', why: expect.stringMatching(/exit code 1/) })
  })

  it('CONTROL: transport 0 and exit code 0 is green, and parks nothing; a failing run (1 and 1) gives its own verdict', async () => {
    const parkLog: [string, number][] = []
    expect(await remoteRun(input([A]), deps(fake({ a: { code: 0, rc: 0 } }, []), { parkLog }))).toMatchObject({ kind: 'merged', rc: 0 })
    expect(await remoteRun(input([A]), deps(fake({ a: { code: 1, rc: 1 } }, [])))).toMatchObject({ kind: 'merged', rc: 1 })
    expect(parkLog).toEqual([])
  })
})

describe('round 5, 5: a parked target is the destination, not the name', () => {
  // project A's target "t1" does not answer, and is parked in the shared cache folder
  const parkedFirst = async (cache: string) => {
    const a = freshRemote({ target: { host: 'host-a' }, opts: { health: { answerMs: 1_000 } } })
    const r = await runRemote(a, { args: ['tests/b.test.mjs'], env: { DVITEST_CACHE_DIR: cache, DVT_FAKE_T1: 'hang' } })
    expect(r.output).toMatch(/target "t1" did not answer/)
  }

  it('another project whose "t1" is another host is not parked; nor is the same project after its host changed', async () => {
    const cache = join(tempDir(), 'cache')
    await parkedFirst(cache)
    const b = freshRemote({ target: { host: 'host-b' } })
    const r = await runRemote(b, { args: ['tests/b.test.mjs'], env: { DVITEST_CACHE_DIR: cache } })
    expect(r.output).not.toContain('is parked')
    expect(r.calls).toEqual(['probe t1', 'run t1'])
  })

  it('CONTROL: another project whose "t1" is the same host is parked', async () => {
    const cache = join(tempDir(), 'cache')
    await parkedFirst(cache)
    const b = freshRemote({ target: { host: 'host-a' } })
    const r = await runRemote(b, { args: ['tests/b.test.mjs'], env: { DVITEST_CACHE_DIR: cache } })
    expect(r.output).toContain('target "t1" is parked')
    expect(r.calls).toEqual([])
  })
})

/** A bare repository holding one commit of `format`, and that commit. */
function history(format: 'sha1' | 'sha256' = 'sha1'): { gitDir: string; head: string; work: string } {
  const work = tempDir()
  git(work, 'init', '-q', `--object-format=${format}`)
  writeFileSync(join(work, 'f.txt'), 'f\n')
  git(work, 'add', '.')
  git(work, 'commit', '-q', '-m', 'one')
  const gitDir = join(tempDir(), 'g.git')
  git(work, 'init', '-q', '--bare', `--object-format=${format}`, gitDir)
  git(work, 'push', '-q', gitDir, 'HEAD:refs/dvitest/r/head')
  return { gitDir, head: git(work, 'rev-parse', 'HEAD').trim(), work }
}

/** Run the target script for `branch` in a fresh tree; what git says HEAD is there. */
function headThere(branch: string | null): { symbolic: string; head: string; want: string } {
  const h = history()
  // the tree in a run folder of its own: the script makes the run's TMPDIR beside it
  const tree = join(tempDir(), 'tree')
  mkdirSync(tree)
  // next to the tree, in a temp dir of its own (removed with the others)
  const out = join(tempDir(), 'head')
  const record = `git symbolic-ref -q HEAD > ${JSON.stringify(out)} || echo DETACHED > ${JSON.stringify(out)}; git rev-parse HEAD >> ${JSON.stringify(out)}`
  const script = targetScript({ run: 'r', up: '.', requires: {}, install: undefined, env: [], localTop: '/t', command: ['bash', '-c', record], history: { gitDir: h.gitDir, branch, head: h.head, base: null } })
  execFileSync('bash', ['-c', script], { cwd: tree, stdio: ['ignore', 'ignore', 'pipe'] })
  const [symbolic, head] = readFileSync(out, 'utf8').trim().split('\n')
  return { symbolic: symbolic!, head: head!, want: h.head }
}

describe('round 5, 6: a detached HEAD stays detached on the target', () => {
  it('detached here: HEAD is detached there, at the snapshot', () => {
    const r = headThere(null)
    expect(r.symbolic).toBe('DETACHED')
    expect(r.head).toBe(r.want)
  })
  it('CONTROL: on a branch here, HEAD is that branch there, at the snapshot', () => {
    const r = headThere('feat/x')
    expect(r.symbolic).toBe('refs/heads/feat/x')
    expect(r.head).toBe(r.want)
  })
})

describe("round 5, 7: dvitest's ssh options win over the user's own", () => {
  /** What ssh would use (`ssh -G` prints it and connects to nothing). */
  const effective = (words: string[]) => {
    const [cmd, ...pre] = sshLine({ name: 'box', transport: 'ssh', host: 'example.invalid', ssh: words }, 9_000)
    const out = execFileSync(cmd!, [...pre, '-G', 'example.invalid'], { encoding: 'utf8', env: { ...process.env, HOME: tempDir() } })
    return Object.fromEntries(out.split('\n').filter(Boolean).map((l) => [l.split(' ')[0], l.slice(l.indexOf(' ') + 1)]))
  }
  it("a user's ServerAliveInterval=0, ControlPath, ControlMaster, ConnectTimeout and BatchMode lose", () => {
    const g = effective(['ssh', '-F', '/dev/null', '-o', 'ServerAliveInterval=0', '-o', 'ServerAliveCountMax=99', '-o', 'ControlPath=/tmp/user-%C', '-o', 'ControlMaster=auto', '-o', 'ConnectTimeout=600', '-o', 'BatchMode=no'])
    expect(g.serveraliveinterval).toBe('3')
    expect(g.serveralivecountmax).toBe('3')
    // `ssh -G` prints no controlpath line for `none`
    expect(g.controlpath ?? 'none').toBe('none')
    expect(g.controlmaster).toBe('false')
    expect(g.connecttimeout).toBe('9')
    expect(g.batchmode).toBe('yes')
  })
  it("CONTROL: the user's other options still apply (a port)", () => {
    expect(effective(['ssh', '-F', '/dev/null', '-p', '2222']).port).toBe('2222')
  })
})

describe('round 5, 8: paths in the report are rewritten as JSON string content', () => {
  // a blob as vitest writes it (flatted): the root's second item is the file list, its one file names
  // the path at index 2
  const blobNaming = (path: string) => JSON.stringify([['1', '3'], VERSION, `${path}/tests/a.test.mjs`, ['4'], { filepath: '2', projectName: '5' }, ''])
  it('a local checkout path with a quote and a backslash: the report parses and names it', () => {
    const local = '/local/my "odd\\ checkout'
    const r = readResult(tarOf({ [BLOB]: blobNaming('/target/top'), rc: '0\n', top: '/target/top', modules: NO_MODULES }), tempDir(), VERSION, local, RUN)
    if (!r.ok) throw new Error(r.why)
    const v = JSON.parse(readFileSync(join(r.blobDir, `${RUN}.json`), 'utf8')) as unknown[]
    expect(v[2]).toBe(`${local}/tests/a.test.mjs`)
    expect(r.files).toEqual([{ project: '', file: `${local}/tests/a.test.mjs` }])
  })
  it('a target path with a quote is rewritten too', () => {
    const target = '/work/runs/a "b'
    const r = readResult(tarOf({ [BLOB]: blobNaming(target), rc: '0\n', top: target, modules: NO_MODULES }), tempDir(), VERSION, '/local/top', RUN)
    if (!r.ok) throw new Error(r.why)
    const v = JSON.parse(readFileSync(join(r.blobDir, `${RUN}.json`), 'utf8')) as unknown[]
    expect(v[2]).toBe('/local/top/tests/a.test.mjs')
  })
})

describe('round 5, 9: a sha256 checkout', () => {
  /** One ssh-transport run (the fake ssh runs here) of a checkout of `format`; what HEAD and the
   *  object format are on the target. */
  async function sent(format: 'sha1' | 'sha256', home: string): Promise<{ code: number; head: string; there: string[] }> {
    const h = history(format)
    const out = join(home, `${format}.out`)
    const run = `${Date.now()}-1-${format}`
    const stage = tempDir()
    writeFileSync(join(stage, 'f.txt'), 'f\n')
    const record = `{ git rev-parse HEAD; git rev-parse --show-object-format; } > ${JSON.stringify(out)}`
    const script = targetScript({ run, up: '.', history: { gitDir: '.dvitest/git/k.git', branch: 'main', head: h.head, base: null }, requires: {}, install: undefined, env: [], localTop: h.work, command: ['bash', '-c', record] })
    const r = await withEnv({ FAKE_HOME: home }, () =>
      sshTransport().run({
        target: { name: 'box', transport: 'ssh', host: 'h', ssh: [FAKE_SSH] },
        run,
        top: h.work,
        cwd: h.work,
        script,
        history: { head: h.head, base: null, repo: join(h.work, '.git') },
        gitDir: '.dvitest/git/k.git',
        signal: new AbortController().signal,
        onStderr: () => {},
        answerMs: 30_000,
        send: { dir: stage, files: ['f.txt'] },
      } as TransportRun),
    )
    return { code: r.code, head: h.head, there: existsSync(out) ? readFileSync(out, 'utf8').trim().split('\n') : [] }
  }

  it('the history arrives, HEAD is the snapshot in sha256; after a sha1 run the repository is made again', async () => {
    const home = tempDir()
    const one = await sent('sha1', home)
    expect(one.code).toBe(0)
    expect(one.there).toEqual([one.head, 'sha1'])
    const two = await sent('sha256', home)
    expect(two.code).toBe(0)
    expect(two.there).toEqual([two.head, 'sha256'])
    // CONTROL: and back again
    const three = await sent('sha1', home)
    expect(three.code).toBe(0)
    expect(three.there).toEqual([three.head, 'sha1'])
  })
})
