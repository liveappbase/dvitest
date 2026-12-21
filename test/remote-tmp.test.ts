// Pins THE RUN'S TEMP FOLDER AND RUN FOLDER ON AN SSH TARGET (the fake ssh: the far side is this machine).
// - THE LENGTH: a run's TMPDIR there is `<dir>/<run id>/tmp`, with `dir` as its physical absolute path and a
//   run id of `<epoch ms>-<6 hex>` (20 characters): `len(dir) + 25` bytes in all. A test of the sent tree
//   writes the TMPDIR it sees; the id is the one the run's `started` line names.
// - A SOCKET FITS: with a `dir` whose real path is 24 bytes, a test that listens on
//   `<TMPDIR>/a/b/c/<40 characters>.sock` (101 bytes) and connects to it passes. The old layout
//   (`run-tmp` and a 26-character id) makes that path 111 bytes, over the limit on macOS and Linux.
// - NO CLASH: a run folder that is already there under the run's id makes the run not ready (125), and
//   the folder is left as it was: two runs never share one. CONTROL: a fresh id runs. A run sent again
//   with the same id to the same target after its first attempt ended (a readmission) runs.
// - MIXED VERSIONS (the run folders' janitor): a folder named by the production id maker for now, with
//   no pid file, stays; one named for two hours ago goes. A janitor of an older release reads the
//   leading number the same way (epoch ms). The ref sweeps' half of this is in slot-script.test.ts.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { TransportRun } from '../src/remote/types.js'
import { fakeSsh, withFakeEnv } from './support/fake-tools.js'
import { cleanupFixtures, REPO, registerTemp, tempDir } from './support/fixture.js'
import { copyHarness, freshRemote, git, runRemote, writeRemoteConfig } from './support/remote.js'

afterAll(cleanupFixtures)

const SSH = fakeSsh()
const ID = /^\d{13}-[0-9a-f]{6}$/

const put = (path: string, body: string) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, body)
}
const commit = (dir: string, msg: string) => {
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', msg)
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
}

/** A tree whose one target is the ssh transport with the fake ssh, its runs folder `runs` (by default the
 *  tree's ignored `target-runs`, below the tree's node_modules); the test file `body` is in it; DVT_TMP_OUT
 *  reaches the target. The run, its runs folder, and the out file's text. */
async function sshRun(runs: string | null, body: string): Promise<{ code: number | null; output: string; out: string; runs: string }> {
  const dir = freshRemote()
  const into = runs ?? join(dir, 'target-runs')
  writeRemoteConfig(dir, { opts: { env: ['DVT_TMP_OUT'] }, target: { transport: 'ssh', host: 'h', ssh: [SSH], dir: into } })
  put(join(dir, 'tests', 'tmpdir.test.mjs'), body)
  commit(dir, 'a test that reads its temp folder')
  const home = join(dir, 'target-home')
  mkdirSync(home, { recursive: true })
  const out = join(tempDir(), 'out.txt')
  const r = await withFakeEnv({ FAKE_HOME: home }, () => runRemote(dir, { args: ['tmpdir.test'], env: { DVT_TMP_OUT: out } }))
  return { code: r.code, output: r.output, out: existsSync(out) ? readFileSync(out, 'utf8') : '', runs: into }
}

describe('the run\'s TMPDIR on an ssh target', () => {
  it('is `<physical dir>/<20-character run id>/tmp`: len(dir) + 25 bytes', async () => {
    const r = await sshRun(null, "import { it } from 'vitest'\nimport { writeFileSync } from 'node:fs'\nit('notes TMPDIR', () => { writeFileSync(process.env.DVT_TMP_OUT, String(process.env.TMPDIR)) })\n")
    expect(r.output).toMatch(/dvitest: started \S+/)
    expect(r.code, r.output).toBe(0)
    const real = realpathSync(r.runs)
    const id = r.out.slice(real.length + 1).split('/')[0]
    expect(id, r.out).toMatch(ID)
    expect(r.out).toBe(`${real}/${id}/tmp`)
    expect(r.out.length).toBe(real.length + 25)
  })

  it('a test that opens a Unix socket at <TMPDIR>/a/b/c/<40 characters>.sock under a 24-byte dir: it listens, connects, and passes', async () => {
    // a folder whose REAL path is 24 bytes (on macOS /tmp is /private/tmp): made here, removed with the cells' own
    const made = realpathSync(mkdtempSync('/tmp/d'))
    registerTemp(made)
    expect(made.length, made).toBeLessThanOrEqual(22)
    const runs = join(made, 'x'.repeat(24 - made.length - 1))
    mkdirSync(runs)
    expect(realpathSync(runs).length).toBe(24)
    // the target's copy finds vitest and the harness above its run folder
    copyHarness(runs)
    symlinkSync(join(REPO, 'node_modules', 'vitest'), join(runs, 'node_modules', 'vitest'))
    const body = [
      "import { it, expect } from 'vitest'",
      "import { mkdirSync, writeFileSync } from 'node:fs'",
      "import { createServer, connect } from 'node:net'",
      "import { join } from 'node:path'",
      "it('listens on a socket under TMPDIR and connects to it', async () => {",
      "  const d = join(process.env.TMPDIR, 'a', 'b', 'c')",
      '  mkdirSync(d, { recursive: true })',
      `  const p = join(d, '${'s'.repeat(40)}.sock')`,
      '  writeFileSync(process.env.DVT_TMP_OUT, p)',
      "  const srv = createServer((s) => s.end('ok'))",
      "  await new Promise((res, rej) => { srv.once('error', rej); srv.listen(p, res) })",
      "  const got = await new Promise((res, rej) => { const c = connect(p); let b = ''; c.on('data', (x) => (b += x)); c.on('end', () => res(b)); c.on('error', rej) })",
      '  await new Promise((res) => srv.close(res))',
      "  expect(got).toBe('ok')",
      '})',
      '',
    ].join('\n')
    const r = await sshRun(runs, body)
    expect(r.output).toMatch(/dvitest: started \S+/)
    expect(r.output).not.toMatch(/RED/)
    expect(r.code, r.output).toBe(0)
    expect(r.out.length, r.out).toBe(101)
  })
})

/** A transport request for run `run` to an ssh target (the fake ssh) whose runs folder is `dir`. */
function request(run: string, dir: string): TransportRun {
  const top = tempDir()
  writeFileSync(join(top, 'notes.txt'), 'n\n')
  return {
    target: { name: 'box', transport: 'ssh', host: 'h', ssh: [SSH], dir },
    run,
    top,
    cwd: top,
    script: 'true',
    history: null,
    gitDir: '.dvitest/git/k.git',
    signal: new AbortController().signal,
    onStderr: () => {},
    answerMs: 30_000,
    send: { dir: top, files: ['notes.txt'] },
  } as TransportRun
}

async function send(run: string, home: string, dir: string): Promise<{ code: number; err: string }> {
  const { sshTransport } = await import('../src/remote/transports.js')
  let err = ''
  const res = await withFakeEnv({ FAKE_HOME: home }, () => sshTransport().run({ ...request(run, dir), onStderr: (b: Buffer) => (err += b.toString()) }))
  return { code: res.code, err }
}

describe('the run folder on an ssh target: never two runs in one', () => {
  it('a run folder already there under the run\'s id: not ready (125), and the folder is left as it was', async () => {
    const home = tempDir()
    const runs = join(home, 'runs')
    const id = `${Date.now()}-c1a5e0`
    mkdirSync(join(runs, id), { recursive: true })
    writeFileSync(join(runs, id, 'first.txt'), 'the first run\n')
    const r = await send(id, home, runs)
    expect(r.code, r.err).toBe(125)
    expect(r.err).toContain('dvitest: target not ready: ')
    expect(readdirSync(join(runs, id))).toEqual(['first.txt'])
  })

  it('CONTROL: a fresh id runs, and its folder goes at the end', async () => {
    const home = tempDir()
    const runs = join(home, 'runs')
    mkdirSync(join(runs, `${Date.now()}-c1a5e0`), { recursive: true })
    const id = `${Date.now()}-0f0e01`
    const r = await send(id, home, runs)
    expect(r.code, r.err).toBe(0)
    expect(existsSync(join(runs, id))).toBe(false)
  })

  it('a run sent again with the same id to the same target after its first attempt ended (a readmission): it runs', async () => {
    const home = tempDir()
    const runs = join(home, 'runs')
    const id = `${Date.now()}-a9a1e5`
    const first = await send(id, home, runs)
    expect(first.code, first.err).toBe(0)
    const again = await send(id, home, runs)
    expect(again.code, again.err).toBe(0)
  })
})

describe('the run folders\' janitor and the run id (an older release on the same target reads it the same)', () => {
  it('a folder named by the id maker for now, with no pid file, stays; one named for two hours ago goes', async () => {
    const { runId } = await import('../src/remote/start.js')
    const home = tempDir()
    const runs = join(home, 'runs')
    const now = runId(Date.now())
    const old = runId(Date.now() - 2 * 3600_000)
    mkdirSync(join(runs, now), { recursive: true })
    mkdirSync(join(runs, old), { recursive: true })
    const r = await send(runId(Date.now()), home, runs)
    expect(r.code, r.err).toBe(0)
    expect(existsSync(join(runs, now)), 'a run of now').toBe(true)
    expect(existsSync(join(runs, old)), 'a run of two hours ago').toBe(false)
    expect(now).toMatch(ID)
  })
})
