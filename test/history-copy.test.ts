// Pins ONE HISTORY COPY PER REPOSITORY, here and on a target, at function level (the real send check
// and the real ssh and rtest transports over the fakes, so git really packs and really receives):
// - NAMES: the worktrees of one clone share one name on a target and one store here; two origins, and two
//   clones with no origin, do not. The name holds the repository's name, no credential of its
//   URL, and the layout (a dvitest with another layout never removes a copy this one uses).
// - THE SECOND PUSH IS SMALL: a run leaves one kept ref (`refs/dvitest-base/<default branch>`) on
//   the target after its own refs are gone, so the next push sends only what is new. CONTROL: with
//   the kept ref removed the same push sends the whole history again.
// - TWO FIRST USES AT ONCE: several runs, and several processes here, make one new copy together and
//   every one works. (A plain `git init` of one folder by two processes fails about one time in four.)
// - THE STORE HERE is collected by git when it holds many packs (one comes with each new remote sha).
// - AN UNUSED COPY GOES after 14 days, here and in a target's DEFAULT folder only. CONTROLS that stay:
//   one used lately (each of the times that says so), a folder of another name, one with no layout
//   file, a link, and everything when the target names its own `gitDir`.
import { execFile, execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'
import { gitInfo } from '../src/remote/git.js'
import { targetScript } from '../src/remote/script.js'
import { prepareSend } from '../src/remote/sendcheck.js'
import { fetchRemote, openStore, ownGit } from '../src/remote/store.js'
import { defaultGitDir, HISTORY_LAYOUT, rtestTransport, sshTransport } from '../src/remote/transports.js'
import type { Target, TransportRun } from '../src/remote/types.js'
import { fakeRtest, fakeSsh, withFakeEnv } from './support/fake-tools.js'
import { cleanupFixtures, REPO, tempDir } from './support/fixture.js'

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

const onTarget = <T>(home: string, fn: () => Promise<T>): Promise<T> => withFakeEnv({ FAKE_HOME: home, FAKE_RTEST_LOG: join(home, 'rtest.log') }, fn)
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
      expect(await send(other, cache)).toMatchObject({ code: 0, stderr: expect.stringContaining('HISTORY-OK') })
      const second = bytes(g)
      expect(second - first).toBeGreaterThan(0)
      expect(second - first).toBeLessThan(BIG / 10)
      execFileSync('git', ['--git-dir', g, 'update-ref', '-d', 'refs/dvitest-base/main'], { env: plain })
      expect((await send(other, cache)).code).toBe(0)
      expect(bytes(g) - second).toBeGreaterThan(BIG)
    })
  })
})

describe('two first uses at once', () => {
  it('on a target: six runs from two worktrees into one new copy all work', async () => {
    const main = clone('repo', 'https://git.example.com/t/repo.git')
    const other = worktree(main, 'other')
    const cache = tempDir()
    for (let round = 0; round < 3; round++) {
      const home = tempDir()
      const got = await onTarget(home, () => Promise.all([main, other, main, other, main, other].map((d) => send(d, cache))))
      for (const r of got) expect(r).toMatchObject({ code: 0, stderr: expect.stringContaining('HISTORY-OK') })
      // one copy, and nothing half-made beside it
      expect(readdirSync(join(home, '.dvitest/git'))).toEqual([`${gitInfo(main)!.key}.git`])
      expect(readdirSync(join(home, '.dvitest/git', `${gitInfo(main)!.key}.git`)).filter((f) => f.includes('.new'))).toEqual([])
    }
  })

  it('here: processes that open one new store together all get a store that works', async () => {
    const main = clone('repo', 'https://git.example.com/t/repo.git')
    const code = `const s = await import(${JSON.stringify(join(REPO, 'dist/src/remote/store.js'))}); const st = s.openStore(process.argv[1], process.argv[2]); s.fetchRemote(st, process.argv[2], process.argv[3]); s.ownGit(st, ['cat-file', '-e', process.argv[3] + ':big.bin'])`
    for (let round = 0; round < 4; round++) {
      const cache = tempDir()
      await Promise.all(Array.from({ length: 6 }, () => promisify(execFile)(process.execPath, ['--input-type=module', '-e', code, cache, main, git(main, 'rev-parse', 'HEAD')])))
      expect(readdirSync(join(cache, 'history'))).toHaveLength(1)
    }
  })
})

describe('the shared store is collected', () => {
  it('a store with many packs is packed again after a fetch, and still holds the history', () => {
    const main = clone('repo', 'https://git.example.com/t/repo.git')
    const store = openStore(tempDir(), main)
    // git's own limits, made small, and the collection in the foreground
    ownGit(store, ['config', 'gc.autoPackLimit', '3'])
    ownGit(store, ['config', 'gc.autoDetach', 'false'])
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
      gone: [copyOn(root, `old-tree-${H}.git`, 15), copyOn(root, `repo-${H}-v2.git`, 40)],
      stay: [
        copyOn(root, `lately-${H}.git`, 13),
        copyOn(root, `push-${H}.git`, 30, { fresh: 'refs/dvitest' }),
        copyOn(root, `ends-${H}.git`, 30, { fresh: 'refs' }),
        copyOn(root, `setup-${H}.git`, 30, { fresh: '.' }),
        copyOn(root, 'mine.git', 30),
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
        expect(readdirSync(root)).toContain(own ? 'shared.git' : `${gitInfo(main)!.key}.git`)
        expect(p.gone.map((f) => existsSync(f))).toEqual(own ? [true, true] : [false, false])
        expect(p.stay.filter((f) => !existsSync(f))).toEqual([])
        expect(readdirSync(root).filter((f) => f.includes('.gone'))).toEqual([])
      }
    })
  }

  it('a copy in use is new again at each run, so it never ages out', async () => {
    const main = clone('repo', 'https://git.example.com/t/repo.git')
    const home = tempDir()
    const cache = tempDir()
    const g = join(home, '.dvitest/git', `${gitInfo(main)!.key}.git`)
    await onTarget(home, async () => {
      await send(main, cache)
      age(30, join(g, 'refs'), g)
      await send(main, cache)
    })
    expect(Date.now() - statSync(g).mtimeMs).toBeLessThan(DAY * 1000)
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
    const stay = [make(`new-${h}.git`, 13), make('mine.git', 30), join(cache, 'known', `new-${h}.json`)]
    const own = openStore(cache, main)
    expect(existsSync(old)).toBe(false)
    expect(existsSync(join(cache, 'known', `tree-${h}.json`))).toBe(false)
    expect(stay.filter((f) => !existsSync(f))).toEqual([])
    // its own store is never removed, however old, and is new again
    age(60, own)
    expect(openStore(cache, main)).toBe(own)
    expect(Date.now() - statSync(own).mtimeMs).toBeLessThan(DAY * 1000)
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
