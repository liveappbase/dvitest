// Pins THE HISTORY PUSH NEVER READS THE USER'S REPOSITORY (review round 3), at function level: the
// real send check and the real ssh transport, over a fake ssh that runs the far side here
// (test/support/fake-ssh.sh), so `git push` really packs and `git receive-pack` really receives.
// The history goes from a repository dvitest owns (in its cache folder), never from the user's:
// - (1) an annotated tag that is not pushed, on a commit of the remote branch, with
//   `push.followTags=true` in the user's GLOBAL and REPOSITORY config: the target's history has no
//   `refs/tags/*`, and NO object on it (every object read, reachable or not) holds the tag's
//   canary or its tagger. CONTROL: the same search finds them once the tag is pushed on purpose.
// - (3) the same with `push.followTags=true` in the REPOSITORY config only.
// - (2) a `pre-push` and a `reference-transaction` hook in the user's repository write no marker.
//   CONTROL: the same hooks fire on a push the user makes from that repository.
// - (4) the push still works with the user's GLOBAL config holding `url.<x>.insteadOf` and
//   `pushInsteadOf` rules for the target's host and a credential helper; the helper never runs.
// - `push.gpgSign=true` (global and repository config) does not make the push fail.
// - THE USER'S `.git` GETS NOTHING: no new file and no ref from the send check and the push (also
//   with `core.splitIndex=true`, which would put a `sharedindex.*` file there). CONTROL: a plain
//   `git add` in the same repository does add files there (the listing sees a change).
// - THE TARGET'S RECEIVE HOOKS NEVER RUN (round 3): every receive hook planted in the target's git
//   cache, then a second send over ssh and over rtest -> no hook marker (CONTROL: a plain push to that
//   cache runs every hook); every git call of the transport on the target, and its receive-pack, has
//   hooks and fsmonitor off and no system or global config, from ONE construction (the string is
//   spelled once in the source). The second send must succeed, with its own snapshot on the target,
//   before the hooks' silence counts.
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { prepareSend } from '../src/remote/sendcheck.js'
import type { TransportRun } from '../src/remote/types.js'
import { fakeRtest, fakeSsh, withFakeEnv } from './support/fake-tools.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'

afterAll(cleanupFixtures)

const FAKE_SSH = fakeSsh()
const FAKE_RTEST = fakeRtest()
const id = () => Math.random().toString(16).slice(2, 10)
const CANARY = () => ['gh', 'p_', `Tg9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1Qq0${id().slice(0, 6)}`].join('')
const TAGGER = 'private-person@corp.example'

const git = (dir: string, ...a: string[]): string =>
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...a], {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()

/** Run `fn` with these variables set in this process (the transports pass process.env on). */
async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  return withFakeEnv(vars, fn)
}

/** A repository on `main` with origin/main at its first commit, one unpushed commit on top and a
 *  changed file (so the send check writes a blob and makes a snapshot). */
function repo(): { dir: string; remote: string } {
  const dir = tempDir()
  git(dir, 'init', '-q')
  // no background maintenance after a commit: it would race the cell that lists .git
  git(dir, 'config', 'maintenance.auto', 'false')
  git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/main')
  writeFileSync(join(dir, 'a.txt'), 'hello\n')
  git(dir, 'add', '.')
  git(dir, 'commit', '-q', '-m', 'first')
  const remote = git(dir, 'rev-parse', 'HEAD')
  git(dir, 'update-ref', 'refs/remotes/origin/main', remote)
  writeFileSync(join(dir, 'b.txt'), 'second\n')
  git(dir, 'add', '.')
  git(dir, 'commit', '-q', '-m', 'unpushed')
  writeFileSync(join(dir, 'a.txt'), `changed ${id()}\n`)
  return { dir, remote }
}

/** An annotated tag on `at`, not pushed, whose message holds `canary`, by a tagger of its own. */
function tag(dir: string, at: string, canary: string): void {
  execFileSync('git', ['-c', 'tag.gpgsign=false', 'tag', '-a', 'v9', at, '-m', `release notes ${canary}`], {
    cwd: dir,
    env: { ...process.env, GIT_COMMITTER_NAME: 'Private Person', GIT_COMMITTER_EMAIL: TAGGER },
    stdio: 'ignore',
  })
}

/** A global git config file with these lines. */
function globalConfig(lines: string): string {
  const f = join(tempDir(), 'gitconfig')
  writeFileSync(f, lines)
  return f
}

const GIT_DIR_ON_TARGET = '.dvitest/git/k.git'

/** The send check and the ssh transport's run, as `start` makes them; the far side is FAKE_HOME. */
async function sendOnce(dir: string, remote: string, env: Record<string, string> = {}, o: { home?: string; transport?: 'ssh' | 'rtest' } = {}): Promise<{ code: number; home: string; stderr: string; target: string; run: string; head: string }> {
  const home = o.home ?? tempDir()
  const cache = tempDir()
  let stderr = ''
  const run = `${Date.now()}-1-${id()}`
  let head = ''
  const code = await withEnv({ FAKE_HOME: home, FAKE_RTEST_LOG: join(home, 'rtest.log'), ...env }, async () => {
    // the staged copy in a folder of its own: rtest's git lists what is ignored in the folder that holds it,
    // never the temp root other cells write into at the same time
    const stage = join(tempDir(), 'stage')
    mkdirSync(stage)
    const set = prepareSend(dir, remote, stage, cache)
    expect(set.findings).toEqual([])
    expect(set.snapshot).toMatch(/^[0-9a-f]{40,64}$/)
    head = set.snapshot!
    const { rtestTransport, sshTransport } = await import('../src/remote/transports.js')
    const r = {
      target: o.transport === 'rtest' ? { name: 'box', transport: 'rtest', host: 'h', ssh: [FAKE_SSH], rtest: FAKE_RTEST } : { name: 'box', transport: 'ssh', host: 'h', ssh: [FAKE_SSH] },
      run,
      top: dir,
      cwd: dir,
      script: 'true',
      history: { head: set.snapshot!, base: { name: 'main', sha: remote }, repo: (set as { store?: string }).store },
      gitDir: GIT_DIR_ON_TARGET,
      signal: new AbortController().signal,
      onStderr: (c: Buffer) => {
        stderr += c.toString()
      },
      answerMs: 30_000,
      send: { dir: set.dir, files: set.files },
    } as unknown as TransportRun
    return (await (o.transport === 'rtest' ? rtestTransport() : sshTransport()).run(r)).code
  })
  return { code, home, stderr, target: join(home, GIT_DIR_ON_TARGET), run, head }
}

/** Every object of the repository `g`, reachable or not, as text. */
const allObjects = (g: string): string =>
  execFileSync('git', ['--git-dir', g, 'cat-file', '--batch-all-objects', '--batch'], { encoding: 'latin1', maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } })
const tagsOn = (g: string): string => execFileSync('git', ['--git-dir', g, 'for-each-ref', 'refs/tags/'], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } }).trim()

/** Every file under the user's .git, with its size and time, and every ref. */
function gitState(dir: string): { files: string[]; refs: string } {
  const files: string[] = []
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name)
      const st = statSync(p)
      if (st.isDirectory()) walk(p)
      else files.push(relative(dir, p))
    }
  }
  walk(join(dir, '.git'))
  return { files: files.sort(), refs: git(dir, 'for-each-ref') }
}

describe('round 3, P1: the history push does not read the user repository', () => {
  it('(1) followTags in the GLOBAL and the REPOSITORY config, an unpushed annotated tag on the base: no tag and no tag object on the target; CONTROL: pushed on purpose, the search finds it', async () => {
    const canary = CANARY()
    const { dir, remote } = repo()
    tag(dir, remote, canary)
    git(dir, 'config', 'push.followTags', 'true')
    const g = globalConfig('[push]\n\tfollowTags = true\n')
    const r = await sendOnce(dir, remote, { GIT_CONFIG_GLOBAL: g })
    expect(r.code, r.stderr).toBe(0)
    expect(tagsOn(r.target)).toBe('')
    const objects = allObjects(r.target)
    expect(objects).toContain('dvitest snapshot')
    expect(objects).not.toContain(canary)
    expect(objects).not.toContain(TAGGER)
    // CONTROL: the tag pushed on purpose, as an extra refspec: the same search finds it
    execFileSync('git', ['-C', dir, 'push', '-q', '--no-verify', r.target, 'refs/tags/v9'], { stdio: 'ignore', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } })
    expect(tagsOn(r.target)).toContain('refs/tags/v9')
    expect(allObjects(r.target)).toContain(canary)
    expect(allObjects(r.target)).toContain(TAGGER)
  })

  it('(3) followTags in the REPOSITORY config only: no tag object on the target', async () => {
    const canary = CANARY()
    const { dir, remote } = repo()
    tag(dir, remote, canary)
    git(dir, 'config', 'push.followTags', 'true')
    const r = await sendOnce(dir, remote, { GIT_CONFIG_GLOBAL: '/dev/null' })
    expect(r.code, r.stderr).toBe(0)
    expect(tagsOn(r.target)).toBe('')
    expect(allObjects(r.target)).not.toContain(canary)
    expect(allObjects(r.target)).not.toContain(TAGGER)
  })

  it('(2) a pre-push and a reference-transaction hook in the user repository write no marker; CONTROL: they fire on a push from that repository', async () => {
    const { dir, remote } = repo()
    const marks = tempDir()
    for (const h of ['pre-push', 'reference-transaction']) {
      const f = join(dir, '.git', 'hooks', h)
      mkdirSync(join(dir, '.git', 'hooks'), { recursive: true })
      writeFileSync(f, `#!/bin/sh\ncat >/dev/null\necho "$@" >> '${join(marks, h)}'\n`)
      chmodSync(f, 0o755)
    }
    const r = await sendOnce(dir, remote, { GIT_CONFIG_GLOBAL: '/dev/null' })
    expect(r.code, r.stderr).toBe(0)
    expect(readdirSync(marks)).toEqual([])
    // CONTROL: a push from the user repository runs both
    const bare = join(tempDir(), 'b.git')
    execFileSync('git', ['init', '-q', '--bare', bare])
    execFileSync('git', ['-C', dir, 'push', '-q', bare, 'HEAD:refs/heads/x'], { stdio: 'ignore', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } })
    execFileSync('git', ['-C', dir, 'fetch', '-q', bare, 'refs/heads/x:refs/remotes/b/x'], { stdio: 'ignore', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } })
    expect(readdirSync(marks).sort()).toEqual(['pre-push', 'reference-transaction'])
  })

  it('(4) url.insteadOf / pushInsteadOf rules for the host and a credential helper in the GLOBAL config do not matter; the helper never runs', async () => {
    const { dir, remote } = repo()
    const marks = tempDir()
    const helper = join(marks, 'helper.sh')
    writeFileSync(helper, `#!/bin/sh\necho ran >> '${join(marks, 'helper-ran')}'\n`)
    chmodSync(helper, 0o755)
    const g = globalConfig(`[url "/nowhere/at/all/"]\n\tinsteadOf = h:\n\tpushInsteadOf = h:\n[credential]\n\thelper = ${helper}\n`)
    const r = await sendOnce(dir, remote, { GIT_CONFIG_GLOBAL: g })
    expect(r.code, r.stderr).toBe(0)
    expect(existsSync(join(r.target, 'objects'))).toBe(true)
    expect(allObjects(r.target)).toContain('dvitest snapshot')
    expect(existsSync(join(marks, 'helper-ran'))).toBe(false)
  })

  it('push.gpgSign=true in the GLOBAL and the REPOSITORY config does not make the push fail', async () => {
    const { dir, remote } = repo()
    git(dir, 'config', 'push.gpgSign', 'true')
    const g = globalConfig('[push]\n\tgpgSign = true\n')
    const r = await sendOnce(dir, remote, { GIT_CONFIG_GLOBAL: g })
    expect(r.code, r.stderr).toBe(0)
    expect(allObjects(r.target)).toContain('dvitest snapshot')
  })

  // the listing races git's own background maintenance after a commit (it takes
  // `.git/objects/maintenance.lock`): the cell's repository turns it off
  it('a commit in the cell repository starts no background maintenance; CONTROL: with it on, the same commit starts one', () => {
    const { dir } = repo()
    const traced = (...a: string[]) => {
      const f = join(tempDir(), 'trace')
      execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, env: { ...process.env, GIT_TRACE: f }, stdio: 'ignore' })
      return readFileSync(f, 'utf8')
    }
    expect(traced('commit', '-q', '--allow-empty', '-m', 'quiet')).not.toMatch(/maintenance run --auto/)
    expect(traced('-c', 'maintenance.auto=true', 'commit', '-q', '--allow-empty', '-m', 'loud')).toMatch(/maintenance run --auto/)
  })

  it("the user's .git gets no new file and no ref (core.splitIndex=true in both configs); CONTROL: a git add there does add one", async () => {
    const { dir, remote } = repo()
    git(dir, 'config', 'core.splitIndex', 'true')
    const g = globalConfig('[core]\n\tsplitIndex = true\n')
    const before = gitState(dir)
    const r = await sendOnce(dir, remote, { GIT_CONFIG_GLOBAL: g })
    expect(r.code, r.stderr).toBe(0)
    expect(gitState(dir)).toEqual(before)
    // CONTROL: the listing sees what git writes there
    git(dir, 'add', 'a.txt')
    expect(gitState(dir).files).not.toEqual(before.files)
  })
})

/** The hooks a push runs in the repository it pushes to. */
const RECEIVE_HOOKS = ['pre-receive', 'update', 'post-receive', 'post-update', 'reference-transaction']

/** Each of RECEIVE_HOOKS in the bare repository `g`, writing its name to `marks` when it runs. */
function plantHooks(g: string, marks: string): void {
  mkdirSync(join(g, 'hooks'), { recursive: true })
  for (const h of RECEIVE_HOOKS) {
    writeFileSync(join(g, 'hooks', h), `#!/bin/sh\ncat >/dev/null 2>&1\necho ran >> '${join(marks, h)}'\n`)
    chmodSync(join(g, 'hooks', h), 0o755)
  }
}

describe("round 3, P1-B: the push runs no hook of the target's git cache", () => {
  for (const transport of ['ssh', 'rtest'] as const) {
    it(`${transport}: a cache with every receive hook planted: no hook runs on the next run's push`, async () => {
      const { dir, remote } = repo()
      const first = await sendOnce(dir, remote, { GIT_CONFIG_GLOBAL: '/dev/null' }, { transport })
      expect(existsSync(join(first.target, 'objects')), first.stderr).toBe(true)
      const marks = tempDir()
      plantHooks(first.target, marks)
      writeFileSync(join(dir, 'a.txt'), `again ${id()}\n`)
      const second = await sendOnce(dir, remote, { GIT_CONFIG_GLOBAL: '/dev/null' }, { transport, home: first.home })
      // THE SECOND PUSH WORKED, with a snapshot of its own: only then does a silent hook mean anything
      expect(second.stderr).not.toContain('the history push failed')
      expect(second.head).not.toBe(first.head)
      const pushed = execFileSync('git', ['--git-dir', first.target, 'rev-parse', `refs/dvitest/${second.run}/head`], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } }).trim()
      expect(pushed).toBe(second.head)
      expect(readdirSync(marks)).toEqual([])
    })
  }
  it('CONTROL: a plain push into the same cache runs them', async () => {
    const { dir, remote } = repo()
    const first = await sendOnce(dir, remote, { GIT_CONFIG_GLOBAL: '/dev/null' })
    const marks = tempDir()
    plantHooks(first.target, marks)
    execFileSync('git', ['-C', dir, 'push', '-q', '--no-verify', first.target, 'HEAD:refs/heads/x'], { stdio: 'ignore', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } })
    expect(readdirSync(marks).sort()).toEqual([...RECEIVE_HOOKS].sort())
  })
  it("the transport's git on the target: ONE construction, with hooks and fsmonitor off and no system or global config, in every call and in receive-pack", async () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'src', 'remote', 'transports.ts'), 'utf8')
    expect(/^const TARGET_GIT = '([^']*)'$/m.exec(src)?.[1]).toBe('GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git -c core.hooksPath=/dev/null -c core.fsmonitor=false')
    expect(src.split('GIT_CONFIG_NOSYSTEM=1').length - 1, 'one spelling in the file').toBe(1)
    const body = src.slice(src.indexOf('async function pushHistory('), src.indexOf('export function rtestTransport('))
    expect(body.match(/\bgit (?:--git-dir|init|-c)/g) ?? [], 'no git of its own').toEqual([])
    expect(body).toContain('${TARGET_GIT} --git-dir')
    expect(body).toContain('${TARGET_GIT} init')
    // (round 6: inside the one ssh construction, the repository's path its `$1`; walled or not, by the target)
    expect(src).toContain('export const targetReceivePack = (walled: boolean): string => sshCommand(')
    expect(src).toContain('${TARGET_GIT} receive-pack "$1"`, walled)')
    expect(body).toContain('`--receive-pack=${targetReceivePack(walled(t))}`')
  })
})
