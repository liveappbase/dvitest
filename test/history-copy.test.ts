// Pins ONE HISTORY COPY PER REPOSITORY, here and on a target, at function level (the real send check
// and the real ssh and rtest transports over the fakes, so git really packs and really receives):
// - NAMES: the worktrees of one clone share one name on a target and one store here; two origins, and two
//   clones with no origin, do not. The name holds the repository's name, no credential of its
//   URL, and the layout (a dvitest with another layout never removes a copy this one uses).
// - THE SECOND PUSH IS SMALL: a run leaves one kept ref (`refs/dvitest-base/<default branch>`) on
//   the target after its own refs are gone, so the next push sends only what is new. CONTROL: with
//   the kept ref removed the same push sends the whole history again.
// - TWO FIRST USES AT ONCE: several runs, and several processes here, make one new copy together and
//   every one works (each cell asserts that at least two met). A history folder that is there with no
//   repository in it (made by the owner, a mount, a killed set-up) is filled in place.
// - THE STORE HERE is collected by git when it holds many packs (one comes with each new remote sha).
// - AN UNUSED COPY GOES after 14 days, here and in a target's DEFAULT folder only. CONTROLS that stay:
//   one used lately (each of the times that says so), a folder of another name, one with no layout
//   file, a link, and everything when the target names its own `gitDir`.
import { execFile, execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { gitInfo } from '../src/remote/git.js'
import { targetScript } from '../src/remote/script.js'
import { prepareSend } from '../src/remote/sendcheck.js'
import { fetchRemote, keepObjects, openStore, ownGit } from '../src/remote/store.js'
import { defaultGitDir, HISTORY_LAYOUT, rtestTransport, sshTransport } from '../src/remote/transports.js'
import type { Target, TransportRun } from '../src/remote/types.js'
import { fakeRtest, fakeSsh, withFakeEnv } from './support/fake-tools.js'
import { cleanupFixtures, onCleanup, REPO, tempDir } from './support/fixture.js'

afterAll(cleanupFixtures)

const FAKE_SSH = fakeSsh()
const FAKE_RTEST = fakeRtest()
const DAY = 86_400
const BIG = 400_000

const git = (dir: string, ...a: string[]): string =>
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', '-c', 'maintenance.auto=false', ...a], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

/** A clone in `<temp>/<name>` whose origin/main holds a file that does not compress. */
function clone(name: string, origin?: string): string {
  const dir = join(tempDir(), name)
  mkdirSync(dir)
  git(dir, 'init', '-q')
  git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/main')
  writeFileSync(join(dir, 'big.bin'), randomBytes(BIG))
  writeFileSync(join(dir, 'a.txt'), 'hello\n')
  git(dir, 'add', '.')
  git(dir, 'commit', '-q', '-m', 'first')
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
  if (origin !== undefined) git(dir, 'config', 'remote.origin.url', origin)
  return dir
}

function worktree(dir: string, name: string): string {
  const at = join(tempDir(), name)
  git(dir, 'worktree', 'add', '-q', '-b', name, at)
  return at
}

let n = 0
const runId = (ageS = 0): string => `${Date.now() - ageS * 1000}-${(++n).toString(16).padStart(6, '0')}`

interface Sent {
  code: number
  stderr: string
}

/** One run as `start` makes it: the send check, the transport, the target's own script. */
async function send(top: string, cache: string, o: { transport?: 'ssh' | 'rtest'; target?: Partial<Target>; gitDir?: string } = {}): Promise<Sent> {
  const g = gitInfo(top)!
  const stage = join(tempDir(), 'stage')
  mkdirSync(stage)
  writeFileSync(join(top, 'a.txt'), `changed ${randomBytes(6).toString('hex')}\n`)
  const set = prepareSend(top, g.base!.sha, stage, cache)
  expect(set.findings).toEqual([])
  // the send check blocks: runs started together all pass it first, so their set-ups really meet
  await Promise.resolve()
  const target = { name: 'box', transport: o.transport ?? 'ssh', host: 'h', ssh: [FAKE_SSH], ...(o.transport === 'rtest' ? { rtest: FAKE_RTEST } : {}), ...o.target } as Target
  const run = runId()
  // the default folder, under the fake home for rtest too (its own is an absolute path of its server)
  const gitDir = o.gitDir ?? target.gitDir ?? `.dvitest/git/${g.key}.git`
  const history = { gitDir, branch: g.branch, head: set.snapshot!, base: g.base }
  // the command proves the run's own history: HEAD is its snapshot, and origin/main its base
  const command = ['bash', '-c', `[ "$(git rev-parse HEAD)" = ${set.snapshot} ] && [ "$(git rev-parse origin/main)" = ${g.base!.sha} ] && git cat-file -e HEAD:big.bin && echo HISTORY-OK >&2`]
  let stderr = ''
  const res = await (o.transport === 'rtest' ? rtestTransport() : sshTransport()).run({
    target,
    run,
    top,
    cwd: top,
    script: targetScript({ run, up: '.', history, requires: {}, install: undefined, env: [], localTop: top, command }),
    history: { head: set.snapshot!, base: g.base, repo: set.store! },
    gitDir,
    signal: new AbortController().signal,
    onStderr: (c: Buffer) => {
      stderr += c.toString()
    },
    answerMs: 30_000,
    send: { dir: set.dir, files: set.files },
  } as unknown as TransportRun)
  return { code: res.code, stderr }
}

const onTarget = <T>(home: string, fn: () => Promise<T>, vars: Record<string, string> = {}): Promise<T> => withFakeEnv({ FAKE_HOME: home, FAKE_RTEST_LOG: join(home, 'rtest.log'), ...vars }, fn)
/** Counts the commands on the target that started while the copy `g` was not there: the runs that met. */
function absentCount(home: string, g: string): { vars: Record<string, string>; count: () => number } {
  const rc = join(tempDir(), 'rc')
  const log = join(home, 'absent.log')
  writeFileSync(rc, `[ -d '${g}/objects' ] || echo absent >> '${log}'\n`)
  return { vars: { FAKE_SSH_RC: rc }, count: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').length : 0) }
}
const plain = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' }
const refs = (g: string): string[] => execFileSync('git', ['--git-dir', g, 'for-each-ref', '--format=%(refname) %(objectname)'], { encoding: 'utf8', env: plain }).split('\n').filter(Boolean)
/** The bytes of every object file and pack in the repository `g`. */
function bytes(g: string): number {
  let sum = 0
  for (const e of readdirSync(join(g, 'objects'), { recursive: true, withFileTypes: true })) if (e.isFile()) sum += statSync(join(e.parentPath, e.name)).size
  return sum
}

describe('one name per repository', () => {
  it('worktrees of one clone share the name on a target and the store here; the name says the repository', () => {
    const main = clone('checkout-folder', 'https://user:s3cretpw@git.example.com/team/widgets.git?token=abc')
    const a = worktree(main, 'feature-a')
    const b = worktree(main, 'feature-b')
    const keys = [main, a, b].map((d) => gitInfo(d)!.key)
    expect(new Set(keys).size).toBe(1)
    expect(keys[0]).toMatch(new RegExp(`^widgets-[0-9a-f]{12}-v${HISTORY_LAYOUT}$`))
    expect(defaultGitDir({ name: 'x', transport: 'ssh' } as Target, keys[0]!)).toBe(`.dvitest/git/${keys[0]}.git`)
    const cache = tempDir()
    const stores = [main, a, b].map((d) => openStore(cache, d))
    expect(new Set(stores).size).toBe(1)
    expect(stores[0]).toMatch(/\/checkout-folder-[0-9a-f]{16}\.git$/)
    expect(readdirSync(join(cache, 'history'))).toHaveLength(1)
  })

  it('the forms of an origin name the repository; CONTROL: other origins, and clones with no origin, have names of their own', () => {
    const key = (origin?: string) => gitInfo(clone('here', origin))!.key
    expect(key('git@git.example.com:team/widgets.git')).toMatch(/^widgets-/)
    expect(key('git@git.example.com:widgets')).toMatch(/^widgets-/)
    expect(key('/srv/git/widgets.git/')).toMatch(/^widgets-/)
    expect(key('https://git.example.com/a/w.git')).not.toBe(key('https://git.example.com/b/w.git'))
    // a credential in the URL is no part of the name: a token that changes makes no new copy
    expect(key('https://ci:tok1@git.example.com/a/w.git')).toBe(key('https://ci:tok2@git.example.com/a/w.git'))
    expect(key('https://ci:tok1@git.example.com/a/w.git')).toBe(key('https://git.example.com/a/w.git'))
    const alone = clone('alone')
    expect(gitInfo(alone)!.key).toMatch(/^alone-/)
    expect(gitInfo(worktree(alone, 'side'))!.key).toBe(gitInfo(alone)!.key)
    expect(gitInfo(clone('alone'))!.key).not.toBe(gitInfo(alone)!.key)
  })
})

describe('the second push sends only what is new', () => {
  it('from another worktree too; CONTROL: with no kept ref the whole history goes again', async () => {
    const home = tempDir()
    const cache = tempDir()
    const main = clone('repo', 'https://git.example.com/t/repo.git')
    const other = worktree(main, 'other')
    const g = join(home, '.dvitest/git', `${gitInfo(main)!.key}.git`)
    await onTarget(home, async () => {
      expect(await send(main, cache)).toMatchObject({ code: 0, stderr: expect.stringContaining('HISTORY-OK') })
      const first = bytes(g)
      expect(first).toBeGreaterThan(BIG)
      // the run's own refs are gone, and the base is kept
      expect(refs(g)).toEqual([`refs/dvitest-base/main ${git(main, 'rev-parse', 'origin/main')}`])
      // a small push is kept as the pack that came (as a big one is), so the bytes here are the bytes sent
      execFileSync('git', ['--git-dir', g, 'config', 'receive.unpackLimit', '1'], { env: plain })
      execFileSync('git', ['--git-dir', g, 'config', 'receive.autogc', 'false'], { env: plain })
      expect(await send(other, cache)).toMatchObject({ code: 0, stderr: expect.stringContaining('HISTORY-OK') })
      const second = bytes(g)
      expect(second - first).toBeGreaterThan(0)
      expect(second - first).toBeLessThan(BIG / 10)
      execFileSync('git', ['--git-dir', g, 'update-ref', '-d', 'refs/dvitest-base/main'], { env: plain })
      expect((await send(other, cache)).code).toBe(0)
      expect(bytes(g) - second).toBeGreaterThan(BIG)
    })
  })

  it('the kept base moves with the default branch, so the pushes stay small', async () => {
    const home = tempDir()
    const cache = tempDir()
    const main = clone('repo', 'https://git.example.com/t/repo.git')
    const g = join(home, '.dvitest/git', `${gitInfo(main)!.key}.git`)
    await onTarget(home, async () => {
      expect((await send(main, cache)).code).toBe(0)
      execFileSync('git', ['--git-dir', g, 'config', 'receive.unpackLimit', '1'], { env: plain })
      execFileSync('git', ['--git-dir', g, 'config', 'receive.autogc', 'false'], { env: plain })
      // the default branch moves, by a commit with a big file of its own
      writeFileSync(join(main, 'big2.bin'), randomBytes(BIG))
      git(main, 'add', 'big2.bin')
      git(main, 'commit', '-q', '-m', 'second')
      git(main, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
      expect((await send(main, cache)).code).toBe(0)
      expect(refs(g)).toEqual([`refs/dvitest-base/main ${git(main, 'rev-parse', 'HEAD')}`])
      const before = bytes(g)
      expect((await send(main, cache)).code).toBe(0)
      expect(bytes(g) - before).toBeLessThan(BIG / 10)
    })
  })
})

describe('two first uses at once', () => {
  it('on a target: six runs from two worktrees into one new copy all work', async () => {
    const main = clone('repo', 'https://git.example.com/t/repo.git')
    const other = worktree(main, 'other')
    const cache = tempDir()
    for (let round = 0; round < 2; round++) {
      const home = tempDir()
      const g = join(home, '.dvitest/git', `${gitInfo(main)!.key}.git`)
      const absent = absentCount(home, g)
      const got = await onTarget(home, () => Promise.all([main, other, main, other, main, other].map((d) => send(d, cache))), absent.vars)
      expect(absent.count(), 'the set-ups did not meet').toBeGreaterThanOrEqual(2)
      expect(got).toEqual(got.map(() => ({ code: 0, stderr: expect.stringContaining('HISTORY-OK') })))
      // one copy, and nothing half-made beside it or in it
      expect(readdirSync(join(home, '.dvitest/git'))).toEqual([`${gitInfo(main)!.key}.git`])
      expect(readdirSync(g).filter((f) => f.includes('.new'))).toEqual([])
    }
  })

  it('here: processes that open one new store together all get a store that works', async () => {
    const main = clone('repo', 'https://git.example.com/t/repo.git')
    // each says it is ready, waits for the start file, and says whether the store was there
    const code = `import { existsSync, readdirSync, writeFileSync } from 'node:fs'
      const s = await import(${JSON.stringify(join(REPO, 'dist/src/remote/store.js'))}); const [, cache, top, sha, dir] = process.argv
      writeFileSync(dir + '/ready-' + process.pid, ''); while (!existsSync(dir + '/go')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2)
      const absent = !existsSync(cache + '/history') || readdirSync(cache + '/history').every((f) => !f.endsWith('.git'))
      const st = s.openStore(cache, top); s.fetchRemote(st, top, sha); s.ownGit(st, ['cat-file', '-e', sha + ':big.bin']); console.log(absent ? 'absent' : 'there')`
    for (let round = 0; round < 3; round++) {
      const cache = tempDir()
      const dir = tempDir()
      const all = Promise.all(Array.from({ length: 6 }, () => promisify(execFile)(process.execPath, ['--input-type=module', '-e', code, cache, main, git(main, 'rev-parse', 'HEAD'), dir])))
      await vi.waitFor(() => expect(readdirSync(dir)).toHaveLength(6), { timeout: 30_000, interval: 20 })
      writeFileSync(join(dir, 'go'), '')
      const got = await all
      expect(got.filter((g) => g.stdout.trim() === 'absent').length, 'the processes did not meet').toBeGreaterThanOrEqual(2)
      expect(readdirSync(join(cache, 'history'))).toHaveLength(1)
    }
  })
})

describe('a history folder that is there but holds no repository is filled', () => {
  const OK = { code: 0, stderr: expect.stringContaining('HISTORY-OK') }
  const cells: [string, string, (g: string) => void][] = [
    ['an empty folder made beforehand', '.dvitest/git/shared.git', (g) => mkdirSync(g, { recursive: true })],
    ['a trailing slash, nothing there yet', '.dvitest/git/shared.git/', () => {}],
    ['only a layout file (a set-up that was killed)', '.dvitest/git/shared.git', (g) => (mkdirSync(g, { recursive: true }), writeFileSync(join(g, 'dvitest-layout'), '3\n'))],
    [
      'an empty folder in one this user cannot write in',
      '.dvitest/git/shared.git',
      (g) => {
        mkdirSync(g, { recursive: true })
        chmodSync(join(g, '..'), 0o555)
      },
    ],
  ]
  for (const [name, gitDir, make] of cells) {
    it(`on a target: ${name}`, async () => {
      const main = clone('repo', 'https://git.example.com/t/repo.git')
      const home = tempDir()
      const cache = tempDir()
      const root = join(home, '.dvitest/git')
      make(join(root, 'shared.git'))
      try {
        const got = await onTarget(home, async () => [await send(main, cache, { target: { gitDir } }), await send(main, cache, { target: { gitDir } })])
        expect(got).toEqual([OK, OK])
        expect(readdirSync(root)).toEqual(['shared.git'])
      } finally {
        chmodSync(root, 0o755)
      }
    })
  }

  it('on a target: an empty folder that six runs fill at once', async () => {
    const main = clone('repo', 'https://git.example.com/t/repo.git')
    const cache = tempDir()
    const home = tempDir()
    mkdirSync(join(home, '.dvitest/git/shared.git'), { recursive: true })
    const absent = absentCount(home, join(home, '.dvitest/git/shared.git'))
    const got = await onTarget(home, () => Promise.all(Array.from({ length: 6 }, () => send(main, cache, { target: { gitDir: '.dvitest/git/shared.git' } }))), absent.vars)
    expect(absent.count(), 'the set-ups did not meet').toBeGreaterThanOrEqual(2)
    expect(got).toEqual(got.map(() => OK))
  })

  /** Programs of these names, first on the target's PATH; each runs its lines, then the real one. */
  const stubs = (lines: Record<string, string>): Record<string, string> => {
    const bin = tempDir()
    for (const [name, body] of Object.entries(lines)) {
      writeFileSync(join(bin, name), `#!/bin/bash\n${body}\nPATH=\${PATH#'${bin}':}; exec ${name} "$@"\n`)
      chmodSync(join(bin, name), 0o755)
    }
    const rc = join(tempDir(), 'rc')
    writeFileSync(rc, `export PATH='${bin}':"$PATH"\n`)
    return { FAKE_SSH_RC: rc }
  }

  it('on a target: another run fills the folder now, and gives up: this run tries again', async () => {
    const main = clone('repo', 'https://git.example.com/t/repo.git')
    const home = tempDir()
    const g = join(home, '.dvitest/git/shared.git')
    mkdirSync(g, { recursive: true })
    // the other run's lock on the config goes when this run waits for its next try
    writeFileSync(join(g, 'config.lock'), '')
    const vars = stubs({ sleep: `[ ! -e '${g}/config.lock' ] || { rm -f '${g}/config.lock'; echo waited >> '${home}/waited'; }` })
    expect(await onTarget(home, () => send(main, tempDir(), { target: { gitDir: '.dvitest/git/shared.git' } }), vars)).toEqual(OK)
    expect(readFileSync(join(home, 'waited'), 'utf8')).toBe('waited\n')
  })

  it('on a target: another run fills the folder now, and is done first: this run touches nothing of it', async () => {
    const main = clone('repo', 'https://git.example.com/t/repo.git')
    const home = tempDir()
    const g = join(home, '.dvitest/git/shared.git')
    const made = join(tempDir(), 'made.git')
    execFileSync('git', ['init', '-q', '--bare', made], { env: plain })
    mkdirSync(g, { recursive: true })
    writeFileSync(join(g, 'config.lock'), '')
    const vars = stubs({
      sleep: `[ ! -e '${g}/config.lock' ] || { rm -f '${g}/config.lock'; cp -R '${made}/.' '${g}/'; echo 3 > '${g}/dvitest-layout'; : > '${home}/done'; }`,
      git: `case " $* " in *' init '*'${g} ') [ ! -e '${home}/done' ] || echo again >> '${home}/again' ;; esac`,
    })
    expect(await onTarget(home, () => send(main, tempDir(), { target: { gitDir: '.dvitest/git/shared.git' } }), vars)).toEqual(OK)
    expect(existsSync(join(home, 'done'))).toBe(true)
    expect(existsSync(join(home, 'again'))).toBe(false)
  })

  it('on a target: the layout file is put in place whole, never written over', async () => {
    const main = clone('repo', 'https://git.example.com/t/repo.git')
    const home = tempDir()
    const g = join(home, '.dvitest/git/shared.git')
    mkdirSync(g, { recursive: true })
    // a write into the file fails, a rename over it does not
    writeFileSync(join(g, 'dvitest-layout'), '3\n', { mode: 0o444 })
    expect(await onTarget(home, () => send(main, tempDir(), { target: { gitDir: '.dvitest/git/shared.git' } }))).toEqual(OK)
    expect(readdirSync(g).filter((f) => f.startsWith('dvitest-layout'))).toEqual(['dvitest-layout'])
  })

  it('on a target: a copy taken away between the look and the touch is made again, and no file is left in its place', async () => {
    const main = clone('repo', 'https://git.example.com/t/repo.git')
    const home = tempDir()
    const cache = tempDir()
    const g = join(home, '.dvitest/git', `${gitInfo(main)!.key}.git`)
    expect(await onTarget(home, () => send(main, cache))).toEqual(OK)
    const vars = stubs({ touch: `[ -e '${home}/taken' ] || { mv '${g}' '${home}/taken'; }` })
    expect(await onTarget(home, () => send(main, cache), vars)).toEqual(OK)
    expect(existsSync(join(home, 'taken/objects'))).toBe(true)
    expect(statSync(g).isDirectory()).toBe(true)
  })

  it('on a target: a folder that cannot be made says why', async () => {
    const main = clone('repo', 'https://git.example.com/t/repo.git')
    const home = tempDir()
    writeFileSync(join(home, 'file'), '')
    const r = await onTarget(home, () => send(main, tempDir(), { target: { gitDir: 'file/g.git' } }))
    expect(r.code).toBe(125)
    expect(r.stderr).toMatch(/keep the history \([^)]*\w[^)]*\)/)
  })

  it('here: a store with no objects folder is repaired', () => {
    const main = clone('repo', 'https://git.example.com/t/repo.git')
    const cache = tempDir()
    const store = openStore(cache, main)
    renameSync(join(store, 'objects'), join(tempDir(), 'objects'))
    expect(openStore(cache, main)).toBe(store)
    fetchRemote(store, main, git(main, 'rev-parse', 'HEAD'))
    ownGit(store, ['cat-file', '-e', `${git(main, 'rev-parse', 'HEAD')}:big.bin`])
    expect(readdirSync(join(cache, 'history'))).toHaveLength(1)
  })

  it('here: another process repairs the store now: this one waits for its turn', () => {
    const main = clone('repo', 'https://git.example.com/t/repo.git')
    const cache = tempDir()
    const store = openStore(cache, main)
    renameSync(join(store, 'objects'), join(tempDir(), 'objects'))
    // the other one's lock on the config, which goes while this one waits
    writeFileSync(join(store, 'config.lock'), '')
    const other = spawn('/bin/sh', ['-c', 'sleep 0.3; rm -f "$1"', 'sh', join(store, 'config.lock')], { stdio: 'ignore' })
    onCleanup(() => other.kill())
    expect(openStore(cache, main)).toBe(store)
    expect(existsSync(join(store, 'objects'))).toBe(true)
  })
})

describe('the shared store is collected', () => {
  it('again and again, in the background: a collection leaves no message that stops the next one', async () => {
    const main = clone('repo', 'https://git.example.com/t/repo.git')
    const store = openStore(tempDir(), main)
    ownGit(store, ['config', 'gc.autoPackLimit', '3'])
    const packs = () => readdirSync(join(store, 'objects/pack')).filter((f) => f.endsWith('.pack')).length
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 4; i++) {
        git(main, 'commit', '-q', '--allow-empty', '-m', `c${round}.${i}`)
        fetchRemote(store, main, git(main, 'rev-parse', 'HEAD'))
      }
      await vi.waitFor(() => expect(packs()).toBeLessThanOrEqual(3), { timeout: 30_000, interval: 100 })
      await vi.waitFor(() => expect(existsSync(join(store, 'gc.pid'))).toBe(false), { timeout: 30_000, interval: 100 })
      expect(existsSync(join(store, 'gc.log')) ? readFileSync(join(store, 'gc.log'), 'utf8') : '').toBe('')
    }
  })

  it('a blob a run sends again is new again, so a collection does not take it before the run is sent', () => {
    const store = openStore(tempDir(), clone('repo', 'https://git.example.com/t/repo.git'))
    const objects = tempDir()
    mkdirSync(join(objects, 'ab'))
    writeFileSync(join(objects, 'ab', 'c'.repeat(38)), 'x')
    keepObjects(objects, store)
    const kept = join(store, 'objects/ab', 'c'.repeat(38))
    age(20, kept)
    keepObjects(objects, store)
    expect(Date.now() - statSync(kept).mtimeMs).toBeLessThan(DAY * 1000)
  })

  it('a store with many packs is packed again after a fetch, and still holds the history', () => {
    const main = clone('repo', 'https://git.example.com/t/repo.git')
    const store = openStore(tempDir(), main)
    // git's own limits, made small, and the collection in the foreground
    ownGit(store, ['config', 'gc.autoPackLimit', '3'])
    ownGit(store, ['config', 'gc.autoDetach', 'false'])
    // the snapshot of another worktree's run: no ref names it
    const loose = ownGit(store, ['hash-object', '-w', '--stdin'], { input: 'a run of now\n' }).trim()
    const packs = () => readdirSync(join(store, 'objects/pack')).filter((f) => f.endsWith('.pack')).length
    const seen: number[] = []
    const shas: string[] = []
    for (let i = 0; i < 6; i++) {
      git(main, 'commit', '-q', '--allow-empty', '-m', `c${i}`)
      shas.push(git(main, 'rev-parse', 'HEAD'))
      fetchRemote(store, main, shas.at(-1)!)
      seen.push(packs())
    }
    expect(Math.max(...seen)).toBeLessThanOrEqual(4)
    for (const s of shas) ownGit(store, ['cat-file', '-e', `${s}:big.bin`])
    ownGit(store, ['cat-file', '-e', loose])
  })

  it('a fetch works while another run holds the lock of the remote ref', () => {
    const main = clone('repo', 'https://git.example.com/t/repo.git')
    const store = openStore(tempDir(), main)
    mkdirSync(join(store, 'refs/dvitest'), { recursive: true })
    writeFileSync(join(store, 'refs/dvitest/remote.lock'), '')
    const sha = git(main, 'rev-parse', 'HEAD')
    fetchRemote(store, main, sha)
    ownGit(store, ['cat-file', '-e', `${sha}:big.bin`])
  })
})

describe('worktrees that send the same new files at once', () => {
  it('every process gets its snapshot, and the store holds every blob of it', async () => {
    const main = clone('repo', 'https://git.example.com/t/repo.git')
    const trees = [main, worktree(main, 'other')]
    const sha = git(main, 'rev-parse', 'origin/main')
    const cache = tempDir()
    fetchRemote(openStore(cache, main), main, sha)
    for (let round = 0; round < 3; round++) {
      const files = Array.from({ length: 40 }, (_, i) => [`f${i}.txt`, `new ${round} ${i} ${randomBytes(6).toString('hex')}\n`] as const)
      for (const t of trees) for (const [f, text] of files) writeFileSync(join(t, f), text)
      const dir = tempDir()
      const code = `import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
        const { prepareSend } = await import(${JSON.stringify(join(REPO, 'dist/src/remote/sendcheck.js'))}); const [, cache, top, sha, dir] = process.argv
        const stage = dir + '/stage-' + process.pid; mkdirSync(stage); writeFileSync(dir + '/ready-' + process.pid, '')
        while (!existsSync(dir + '/go')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2)
        console.log(prepareSend(top, sha, stage, cache).snapshot)`
      const all = Promise.all([...trees, ...trees].map((t) => promisify(execFile)(process.execPath, ['--input-type=module', '-e', code, cache, t, sha, dir])))
      await vi.waitFor(() => expect(readdirSync(dir).filter((f) => f.startsWith('ready'))).toHaveLength(4), { timeout: 30_000, interval: 20 })
      writeFileSync(join(dir, 'go'), '')
      const store = openStore(cache, main)
      for (const { stdout } of await all) for (const [f, text] of files) expect(ownGit(store, ['cat-file', 'blob', `${stdout.trim()}:${f}`])).toBe(text)
    }
    const left = readdirSync(join(openStore(cache, main), 'objects'), { recursive: true }).filter((f) => String(f).includes('tmp_obj'))
    expect(left).toEqual([])
  })
})

/** Set the time of `paths` to `days` ago. */
const age = (days: number, ...paths: string[]): void => {
  const t = Date.now() / 1000 - days * DAY
  for (const p of paths) utimesSync(p, t, t)
}

/** A copy as a dvitest left it on a target: `days` since its last use. */
function copyOn(root: string, name: string, days: number, o: { layout?: boolean; fresh?: string } = {}): string {
  const g = join(root, name)
  execFileSync('git', ['init', '-q', '--bare', g], { env: plain })
  mkdirSync(join(g, 'refs', 'dvitest'))
  if (o.layout !== false) writeFileSync(join(g, 'dvitest-layout'), '3\n')
  age(days, join(g, 'refs', 'dvitest'), join(g, 'refs'), g)
  if (o.fresh !== undefined) age(1, join(g, o.fresh))
  return g
}

describe('an unused copy goes after 14 days', () => {
  const H = 'a1b2c3d4e5f6'
  const plant = (root: string) => {
    mkdirSync(root, { recursive: true })
    const elsewhere = copyOn(tempDir(), `x-${H}.git`, 30)
    symlinkSync(elsewhere, join(root, `link-${H}.git`))
    return {
      gone: [
        copyOn(root, `old-tree-${H}.git`, 15),
        copyOn(root, `repo-${H}-v2.git`, 40),
        // what a clean-up or a set-up that was killed left
        copyOn(root, `cut-${H}-v3.git.gone.77`, 0, { layout: false }),
        copyOn(root, `half-${H}-v3.git.new.78`, 15, { layout: false }),
      ],
      stay: [
        copyOn(root, `lately-${H}.git`, 13),
        copyOn(root, `push-${H}.git`, 30, { fresh: 'refs/dvitest' }),
        copyOn(root, `ends-${H}.git`, 30, { fresh: 'refs' }),
        copyOn(root, `setup-${H}.git`, 30, { fresh: '.' }),
        copyOn(root, 'mine.git', 30),
        copyOn(root, `making-${H}-v3.git.new.79`, 1, { layout: false }),
        copyOn(root, `nolayout-${H}.git`, 30, { layout: false }),
        elsewhere,
        join(root, `link-${H}.git`),
      ],
    }
  }

  for (const transport of ['ssh', 'rtest'] as const) {
    it(`${transport}: in the default folder only; CONTROL: a target with its own gitDir removes nothing`, async () => {
      const main = clone('repo', 'https://git.example.com/t/repo.git')
      for (const own of [false, true]) {
        const home = tempDir()
        const root = join(home, '.dvitest/git')
        const p = plant(root)
        const r = await onTarget(home, () => send(main, tempDir(), { transport, ...(own ? { target: { gitDir: '.dvitest/git/shared.git' } } : {}) }))
        // the fake rtest client sends nothing (125): the set-up and the push went over the same ssh
        expect(r.code).toBe(transport === 'ssh' ? 0 : 125)
        const g = join(root, own ? 'shared.git' : `${gitInfo(main)!.key}.git`)
        expect(refs(g).join('\n')).toMatch(transport === 'ssh' ? /^refs\/dvitest-base\/main / : /refs\/dvitest\/[^/]+\/base /)
        expect(p.gone.map((f) => existsSync(f))).toEqual(p.gone.map(() => own))
        expect(p.stay.filter((f) => !existsSync(f))).toEqual([])
        if (!own) expect(readdirSync(root).filter((f) => f.includes('.gone'))).toEqual([])
      }
    })
  }

  it('a copy is new again from the set-up on, before the push, so no other run takes it meanwhile', async () => {
    const main = clone('repo', 'https://git.example.com/t/repo.git')
    const home = tempDir()
    const cache = tempDir()
    const g = join(home, '.dvitest/git', `${gitInfo(main)!.key}.git`)
    await onTarget(home, () => send(main, cache))
    age(30, join(g, 'refs/dvitest-base'), join(g, 'refs'), g)
    const r = await onTarget(home, () => send(main, cache), { FAKE_SSH_DROP: 'receive-pack' })
    expect(r).toMatchObject({ code: 125, stderr: expect.stringContaining('the history push failed') })
    expect(Date.now() - statSync(g).mtimeMs).toBeLessThan(DAY * 1000)
  })

  it('on a target: at most 5 go per run', async () => {
    const main = clone('repo', 'https://git.example.com/t/repo.git')
    const home = tempDir()
    const root = join(home, '.dvitest/git')
    mkdirSync(root, { recursive: true })
    for (let i = 0; i < 8; i++) copyOn(root, `t${i}-${H}.git`, 20)
    await onTarget(home, () => send(main, tempDir()))
    expect(readdirSync(root).filter((f) => f.includes(H))).toHaveLength(3)
  })

  it('here: the store, with its known-strings file; CONTROLS stay', () => {
    const main = clone('repo', 'https://git.example.com/t/repo.git')
    const cache = tempDir()
    const h = '0123456789abcdef'
    const make = (name: string, days: number): string => {
      const s = join(cache, 'history', name)
      execFileSync('git', ['init', '-q', '--bare', s], { env: plain })
      age(days, s)
      return s
    }
    mkdirSync(join(cache, 'known'), { recursive: true, mode: 0o700 })
    const old = make(`tree-${h}.git`, 15)
    writeFileSync(join(cache, 'known', `tree-${h}.json`), '{}')
    writeFileSync(join(cache, 'known', `new-${h}.json`), '{}')
    const half = [make(`half-${h}.git.new-Ab12Cd`, 15), make(`cut-${h}.git.gone.77`, 0)]
    const stay = [make(`new-${h}.git`, 13), make(`making-${h}.git.new-Ab12Ce`, 1), make('mine.git', 30), join(cache, 'known', `new-${h}.json`)]
    const own = openStore(cache, main)
    expect([old, ...half].filter((f) => existsSync(f))).toEqual([])
    expect(existsSync(join(cache, 'known', `tree-${h}.json`))).toBe(false)
    expect(stay.filter((f) => !existsSync(f))).toEqual([])
    // its own store is never removed, however old, and is new again
    age(60, own)
    expect(openStore(cache, main)).toBe(own)
    expect(Date.now() - statSync(own).mtimeMs).toBeLessThan(DAY * 1000)
  })

  it('here: a store that cannot be removed does not stop the clean-up of the others', () => {
    const cache = tempDir()
    const made = ['a', 'b', 'c'].map((n) => join(cache, 'history', `${n}-0123456789abcdef.git`))
    for (const s of made) {
      mkdirSync(join(s, 'objects/aa'), { recursive: true })
      writeFileSync(join(s, 'objects/aa/x'), '')
      age(20, s)
    }
    const stuck = join(made[0]!, 'objects/aa')
    chmodSync(stuck, 0o555)
    try {
      openStore(cache, clone('repo', 'https://git.example.com/t/repo.git'))
      expect(made.slice(1).filter((f) => existsSync(f))).toEqual([])
    } finally {
      for (const e of readdirSync(join(cache, 'history'))) if (e.startsWith('a-')) chmodSync(join(cache, 'history', e, 'objects/aa'), 0o755)
    }
  })

  it('here: a first clean-up of many old stores is spread over runs', () => {
    const main = clone('repo', 'https://git.example.com/t/repo.git')
    const cache = tempDir()
    for (let i = 0; i < 12; i++) {
      const s = join(cache, 'history', `t${i}-0123456789abcdef.git`)
      mkdirSync(join(s, 'objects'), { recursive: true })
      age(20, s)
    }
    const left = () => readdirSync(join(cache, 'history')).length - 1
    openStore(cache, main)
    expect(left()).toBe(7)
    openStore(cache, main)
    openStore(cache, main)
    expect(left()).toBe(0)
  })
})
