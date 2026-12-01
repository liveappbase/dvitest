// Pins REVIEW ROUND 6 of remote runs: v1 goes remote only in ONE SUPPORTED SHAPE, and every class
// of shape outside it stays here (or, for the ssh words, is refused when the config loads). Real
// vitest runs of the basic fixture sent to the fake target (test/support/local-transport.mjs), and
// function cells where a whole run adds nothing. The one function that decides the shape is pinned
// item by item in remote-shape.test.ts.
// - SSH WORDS (1): the user's own ssh words are an ALLOWLIST read the way ssh reads them (getopt:
//   bundled flags, an option's value in the same word or the next): `-p`, `-l`, `-i`, `-F`, and `-o`
//   with a key from a small list. `-S <path>`, `-M`, `-MS/x`, `-tS x`, `-o ControlMaster=yes`, a
//   jump host (`-J`, `-o ProxyJump=`), a word that is not an option: the config does not load, and
//   the message names the word. In a real run: no transport call. CONTROLS: `-p 2222`, `-i <key>`
//   and the other allowed words load and apply (`ssh -G`); a config file (`-F`, as `~/.ssh/config`
//   is) that turns sharing on and the keepalive off loses to dvitest's options (`ssh -G`). FAILURE
//   MODEL: `-S` itself wins over dvitest's `ControlPath=none` on the ssh line (`ssh -G`), so only
//   the config check can stop it.
// - FILE CHOICE (2): every spec vitest resolved here must be in the list that is sent: a test file
//   git IGNORES, or one outside the git top (`--dir`), keeps the run here with one line naming it,
//   and the run is the local one. CONTROL: the same file tracked goes, and is RED there. The target's
//   `CI` is the laptop's (unset when unset here, also when the target's own environment sets it, as
//   rtest's server does): a config that adds files only under CI runs the same files there as here.
// - HISTORY (3): a checkout with a grafts file, a shallow clone or replace refs stays here, one line
//   naming the cause, before any transport call: an unpushed commit a graft makes the merge base is
//   in NO object on the target. CONTROL: a full clone of the same history goes. Every git call in the
//   user's repository reads no grafts: the merge base under a grafts file is the real one.
// - FOLDERS (4): no content folder (the stage, the store, the known strings,
//   the temp folders) is under the queue folder: with the cache and the queue under ONE parent the
//   run goes and the walk finds every content folder outside the queue folder; with the cache in the
//   queue folder the run stays here. A target's run or history folder inside its queue folder is
//   refused when the config loads. CONTROL: the default folders load.
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { checkRemoteOptions, targetEnv } from '../src/remote/config.js'
import { targetScript } from '../src/remote/script.js'
import { userGit } from '../src/remote/store.js'
import { sshLine } from '../src/remote/transports.js'
import type { Target } from '../src/remote/types.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'
import { waitFor } from './support/queue.js'
import { copyHarness, freshRemote, git, runRemote, startRemote, writeRemoteConfig, type RemoteRun } from './support/remote.js'

afterAll(cleanupFixtures)

const target = (ssh: string[], more: Partial<Target> = {}): Target => ({ name: 'box', transport: 'ssh', host: 'example.invalid', ssh, ...more })
const load = (t: Target) => () => checkRemoteOptions({ targets: [t] })

/** What ssh would use for dvitest's line of `words` (`ssh -G` prints it and connects to nothing). */
function effective(words: string[]): Record<string, string> {
  const [cmd, ...pre] = sshLine(target(words), 9_000)
  const out = execFileSync(cmd!, [...pre, '-G', 'example.invalid'], { encoding: 'utf8', env: { ...process.env, HOME: tempDir() } })
  return Object.fromEntries(out.split('\n').filter(Boolean).map((l) => [l.split(' ')[0], l.slice(l.indexOf(' ') + 1)]))
}

describe('round 6, 1: the user ssh words are an allowlist', () => {
  const refused: [string, string[], string][] = [
    ['-S <path> (a control path of its own)', ['ssh', '-S', '/tmp/userctl'], '-S'],
    ['-M (a master)', ['ssh', '-M'], '-M'],
    ['-MS/x (bundled)', ['ssh', '-MS/x'], '-MS/x'],
    ['-tS x (bundled, the value in the next word)', ['ssh', '-tS', 'x'], '-tS'],
    ['-o ControlMaster=yes', ['ssh', '-o', 'ControlMaster=yes'], 'ControlMaster=yes'],
    ['-oControlPath=/x (bundled -o)', ['ssh', '-oControlPath=/x'], '-oControlPath=/x'],
    ['-o ServerAliveInterval=0', ['ssh', '-o', 'ServerAliveInterval=0'], 'ServerAliveInterval=0'],
    ['-J jump (a jump host gets none of dvitest options)', ['ssh', '-J', 'jump'], '-J'],
    ['-o ProxyJump=jump', ['ssh', '-o', 'ProxyJump=jump'], 'ProxyJump=jump'],
    ['a word that is not an option (ssh would take it as the host)', ['ssh', '-p', '22', 'other-host'], 'other-host'],
    ['--', ['ssh', '--'], '--'],
    ['-o with no value', ['ssh', '-o'], '-o'],
  ]
  for (const [what, words, named] of refused) {
    it(`${what}: the config does not load, and the message names the word`, () => {
      expect(load(target(words))).toThrow(new RegExp(`ssh word "${named.replace(/[$()*+.?[\\\]^{|}/-]/g, '\\$&')}"`))
    })
  }
  it('a word that is not an option is named as such, not read as a flag', () => {
    expect(load(target(['ssh', '-p', '22', 'other-host']))).toThrow(/ssh word "other-host" is not an option/)
    expect(load(target(['ssh', '--']))).toThrow(/ssh word "--" is not an option/)
  })

  it('FAILURE MODEL: -S on the ssh line wins over dvitest ControlPath=none, so only the config check stops it', () => {
    expect(effective(['ssh', '-F', '/dev/null', '-S', '/tmp/userctl']).controlpath).toBe('/tmp/userctl')
  })

  it('CONTROL: -p 2222, -p2222, -i <key>, -l, and -o with an allowed key load, and apply', () => {
    const key = join(tempDir(), 'id_test')
    writeFileSync(key, '')
    const words = ['ssh', '-F', '/dev/null', '-p', '2222', '-i', key, '-l', 'runner', '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'LogLevel=ERROR', '-o', 'IdentitiesOnly=yes', '-oHostKeyAlias=box']
    expect(load(target(words))).not.toThrow()
    expect(load(target(['ssh', '-p2222', '-o', 'port=2223', '-o', 'User=u', '-o', `IdentityFile=${key}`]))).not.toThrow()
    const g = effective(words)
    expect(g.port).toBe('2222')
    expect(g.user).toBe('runner')
    expect(g.identityfile).toBe(key)
    expect(g.hostkeyalias).toBe('box')
  })

  it("CONTROL: a config file (-F, as ~/.ssh/config is read) that shares connections and turns the keepalive off loads, and loses to dvitest's options", () => {
    const cfg = join(tempDir(), 'config')
    writeFileSync(cfg, 'Host *\n  ControlMaster yes\n  ControlPath /tmp/user-%C\n  ControlPersist yes\n  ServerAliveInterval 0\n  ConnectTimeout 600\n')
    expect(load(target(['ssh', '-F', cfg]))).not.toThrow()
    const g = effective(['ssh', '-F', cfg])
    // `ssh -G` prints no controlpath line for `none`
    expect(g.controlpath ?? 'none').toBe('none')
    expect(g.controlmaster).toBe('false')
    expect(g.serveraliveinterval).toBe('3')
    expect(g.connecttimeout).toBe('9')
    // CONTROL of the measure: the same file with no dvitest line in front does share
    const raw = execFileSync('ssh', ['-F', cfg, '-G', 'example.invalid'], { encoding: 'utf8' })
    expect(raw).toMatch(/^controlpath \/tmp\/user-/m)
  })

  it('in a real run: a target with -S <path> does not load, and no transport is called', async () => {
    const dir = freshRemote({ target: { ssh: ['ssh', '-S', '/tmp/userctl'] } })
    const r = await runRemote(dir, { args: ['tests/b.test.mjs'] })
    expect(r.calls).toEqual([])
    expect(r.code).not.toBe(0)
    expect(r.output).toMatch(/ssh word "-S"/)
  })
})

const filesOf = (dir: string, r: RemoteRun): string[] =>
  ((r.raw?.testResults ?? []) as { name: string }[]).map((t) => relative(dir, t.name)).sort()

describe('round 6, 2: every spec resolved here is sent', () => {
  const FAILING = `import { expect, it } from 'vitest'\nit('ignored here, and failing', () => { expect('local').toBe('sent') })\n`
  const ignoredTest = () => {
    const dir = freshRemote()
    writeFileSync(join(dir, '.gitignore'), `${readFileSync(join(dir, '.gitignore'), 'utf8')}*.local.test.mjs\n`)
    git(dir, 'commit', '-qam', 'ignore local tests')
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    writeFileSync(join(dir, 'tests', 'x.local.test.mjs'), FAILING)
    return dir
  }

  it('a test file git ignores: no transport call, one line names it, and the run is the local one (RED)', async () => {
    const dir = ignoredTest()
    const r = await runRemote(dir, { args: ['b.test', 'x.local'] })
    expect(r.calls).toEqual([])
    expect(r.output).toMatch(/dvitest: this run stays here — .*tests\/x\.local\.test\.mjs/)
    expect(r.code, r.output).toBe(1)
    expect(r.output).toContain('ignored here, and failing')
  })

  it('CONTROL: the same file tracked goes to the target, and is RED there', async () => {
    const dir = ignoredTest()
    git(dir, 'add', '-f', 'tests/x.local.test.mjs')
    const r = await runRemote(dir, { args: ['b.test', 'x.local'] })
    expect(r.calls).toEqual(['probe t1', 'run t1'])
    expect(r.code, r.output).toBe(1)
    expect(r.output).toContain('ignored here, and failing')
  })

  it('a spec outside the git top (--dir): no transport call, one line names it', async () => {
    const dir = freshRemote()
    const outside = tempDir()
    mkdirSync(join(outside, 'tests'))
    writeFileSync(join(outside, 'tests', 'z.test.mjs'), `import { it } from 'vitest'\nit('outside the tree', () => {})\n`)
    const r = await runRemote(dir, { args: ['--dir', outside] })
    expect(r.calls).toEqual([])
    expect(r.output).toMatch(/dvitest: this run stays here — .*outside the git work tree/)
    // the local run ran the file outside
    expect(r.code, r.output).toBe(0)
    expect(r.output).toMatch(/z\.test\.mjs \(1 test\)/)
  })

  /** A config that adds `ci/` only when CI is set, as many projects pick files from it. */
  const ciDir = () => {
    const dir = freshRemote()
    const cfg = join(dir, 'vitest.config.mjs')
    writeFileSync(cfg, readFileSync(cfg, 'utf8').replace('test: { ...base }', "test: { ...base, include: process.env.CI ? [...base.include, 'ci/**/*.test.mjs'] : base.include }"))
    mkdirSync(join(dir, 'ci'))
    writeFileSync(join(dir, 'ci', 'only.test.mjs'), `import { it } from 'vitest'\nit('only under CI', () => {})\n`)
    git(dir, 'add', '-A')
    git(dir, 'commit', '-qm', 'ci files')
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    return dir
  }

  it('CI unset here, set on the target (as rtest sets it): the same files run there as here', async () => {
    const dir = ciDir()
    const here = await runRemote(dir, { args: ['b.test', 'only.test'], env: { CI: undefined, DVITEST_LOCAL: '1' } })
    const away = await runRemote(dir, { args: ['b.test', 'only.test'], env: { CI: undefined, DVT_FAKE_CI: 'true' } })
    expect(away.calls).toEqual(['probe t1', 'run t1'])
    expect(filesOf(dir, here)).toEqual(['tests/b.test.mjs'])
    expect(filesOf(dir, away), away.output).toEqual(filesOf(dir, here))
  })

  it('CI set here: the target gets the same value, and runs the same files', async () => {
    const dir = ciDir()
    const here = await runRemote(dir, { args: ['b.test', 'only.test'], env: { CI: '1', DVITEST_LOCAL: '1' } })
    const away = await runRemote(dir, { args: ['b.test', 'only.test'], env: { CI: '1' } })
    expect(away.calls).toEqual(['probe t1', 'run t1'])
    expect(filesOf(dir, here)).toEqual(['ci/only.test.mjs', 'tests/b.test.mjs'])
    expect(filesOf(dir, away), away.output).toEqual(filesOf(dir, here))
  })

  it("the target's script: unset CI when it is not set here, also over a target's own CI; CI=<value> when it is", () => {
    const parts = { run: 'r', up: '.', history: null, requires: {}, install: undefined, localTop: '/t', command: ['node', 'vitest'] }
    const t: Target = { name: 'box', transport: 'ssh', host: 'h', env: { CI: 'from-the-target' } }
    const unset = targetScript({ ...parts, env: targetEnv({}, t, {}) })
    expect(unset).toMatch(/^unset CI$/m)
    expect(unset).not.toContain('from-the-target')
    const set = targetScript({ ...parts, env: targetEnv({}, t, { CI: 'yes' }) })
    expect(set).toMatch(/^export CI=yes$/m)
    expect(set).not.toMatch(/^unset CI$/m)
  })
})

describe('round 6, 3: a history the target cannot rebuild stays here', () => {
  /** In NO object of the fake target's history repository: how many lines hold `canary`. */
  const inTarget = (dir: string, canary: string): number => {
    const g = join(dir, 'target-git')
    if (!existsSync(g)) return 0
    const all = execFileSync('git', ['--git-dir', g, 'cat-file', '--batch-all-objects', '--batch'], { encoding: 'latin1', maxBuffer: 256 * 1024 * 1024 })
    return all.split('\n').filter((l) => l.includes(canary)).length
  }

  /** C0 (the fixture) <- C1 = origin/main; C0 <- C2 (a canary in notes.txt) <- C3 (removed) = HEAD,
   *  never pushed. A graft gives C1 the parent C3, so the merge base under the graft is C3. */
  const grafted = (canary: string) => {
    const dir = freshRemote()
    const c0 = git(dir, 'rev-parse', 'HEAD').trim()
    const c1 = git(dir, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'the remote moved on').trim()
    git(dir, 'update-ref', 'refs/remotes/origin/main', c1)
    writeFileSync(join(dir, 'notes.txt'), `${canary}\n`)
    git(dir, 'add', 'notes.txt')
    git(dir, 'commit', '-qm', 'oops')
    git(dir, 'rm', '-q', 'notes.txt')
    git(dir, 'commit', '-qm', 'removed')
    const c3 = git(dir, 'rev-parse', 'HEAD').trim()
    writeFileSync(join(dir, '.git', 'info', 'grafts'), `${c1} ${c3}\n`)
    return { dir, c0, c1, c3 }
  }

  it('a grafts file: no transport call, one line names it, and the unpushed commit is in no object on the target', async () => {
    const canary = `c6graft${Date.now()}`
    const { dir } = grafted(canary)
    const r = await runRemote(dir, { args: ['tests/b.test.mjs'] })
    expect(r.calls).toEqual([])
    expect(r.output).toMatch(/dvitest: this run stays here — .*grafts/)
    expect(r.code, r.output).toBe(0)
    expect(inTarget(dir, canary)).toBe(0)
  })

  it('CONTROL: the same history with no grafts file goes, and the unpushed commit is in no object on the target', async () => {
    const canary = `c6graft${Date.now()}`
    const { dir } = grafted(canary)
    unlinkSync(join(dir, '.git', 'info', 'grafts'))
    const r = await runRemote(dir, { args: ['tests/b.test.mjs'] })
    expect(r.calls).toEqual(['probe t1', 'run t1'])
    expect(r.code, r.output).toBe(0)
    expect(inTarget(dir, canary)).toBe(0)
    // the search reads the target's history (the remote sha is there)
    expect(inTarget(dir, git(dir, 'rev-parse', 'origin/main').trim())).toBeGreaterThan(0)
  })

  it("every git call in the user's repository reads no grafts: the merge base is the real one", () => {
    const { dir, c0, c1 } = grafted(`c6graft${Date.now()}`)
    // CONTROL of the measure: the user's git, as the user runs it, does read the graft
    expect(git(dir, 'merge-base', 'HEAD', c1).trim()).not.toBe(c0)
    expect(userGit(dir, ['merge-base', 'HEAD', c1]).trim()).toBe(c0)
  })

  /** A repository with two commits, origin/main at the second, as a remote to clone from. */
  const origin = () => {
    const dir = freshRemote()
    writeFileSync(join(dir, 'second.txt'), 'two\n')
    git(dir, 'add', 'second.txt')
    git(dir, 'commit', '-qm', 'second')
    return dir
  }

  it('a shallow clone: no transport call, and one line names it', async () => {
    const src = origin()
    const dir = tempDir()
    git(dir, 'clone', '-q', '--depth', '1', `file://${src}`, '.')
    copyHarness(dir)
    expect(git(dir, 'rev-parse', '--is-shallow-repository').trim()).toBe('true')
    const r = await runRemote(dir, { args: ['tests/b.test.mjs'] })
    expect(r.calls).toEqual([])
    expect(r.output).toMatch(/dvitest: this run stays here — .*shallow/)
    expect(r.code, r.output).toBe(0)
  })

  it('CONTROL: a full clone of the same history goes', async () => {
    const src = origin()
    const dir = tempDir()
    git(dir, 'clone', '-q', `file://${src}`, '.')
    copyHarness(dir)
    const r = await runRemote(dir, { args: ['tests/b.test.mjs'] })
    expect(r.calls, r.output).toEqual(['probe t1', 'run t1'])
    expect(r.code, r.output).toBe(0)
  })

  it('replace refs: no transport call, and one line names them', async () => {
    const dir = freshRemote()
    const other = git(dir, 'commit-tree', 'HEAD^{tree}', '-m', 'another history').trim()
    git(dir, 'replace', 'HEAD', other)
    const r = await runRemote(dir, { args: ['tests/b.test.mjs'] })
    expect(r.calls).toEqual([])
    expect(r.output).toMatch(/dvitest: this run stays here — .*replace ref/)
  })
})

/** Every folder under `root` (itself included); a link is not followed, node_modules not walked. */
function folders(root: string): string[] {
  const out: string[] = []
  const walk = (p: string) => {
    let st
    try {
      st = lstatSync(p)
    } catch {
      return
    }
    if (!st.isDirectory()) return
    out.push(p)
    for (const n of readdirSync(p)) if (n !== 'node_modules') walk(join(p, n))
  }
  walk(root)
  return out
}
const under = (p: string, dir: string) => p === dir || p.startsWith(`${dir}/`)

describe('round 6, 4: no content folder is under the queue folder', () => {
  it('the cache, the queue and the temp folder under ONE parent: the run goes, and every content folder is outside the queue folder', async () => {
    const dir = freshRemote()
    const parent = join(dir, 'p')
    const queue = join(parent, 'queue')
    mkdirSync(join(parent, 'tmp'), { recursive: true })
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
    writeRemoteConfig(dir, { target: { env: { DVT_PIDS: pids, DVT_GO: go } } })
    const s = startRemote(dir, { args: ['tests/wait.test.mjs'], env: { DVITEST_CACHE_DIR: parent, DVITEST_QUEUE_DIR: queue, TMPDIR: join(parent, 'tmp') }, timeoutMs: 90_000 })
    await waitFor(() => existsSync(pids) && readFileSync(pids, 'utf8').trim() !== '', 60_000, 'the test on the target')
    const seen = folders(parent)
    writeFileSync(go, '')
    const r = await s.done
    expect(r.code, r.output).toBe(0)
    expect(r.output).toContain('to target "t1"')
    // the walk saw the content folders, and the queue folder was used
    const content = seen.filter((p) => /[\\/](stage|history|known)([\\/]|$)/.test(p) || /[\\/]dvitest-[^\\/]+$/.test(p))
    expect(content.some((p) => p.endsWith(`${'/'}stage`)), seen.join('\n')).toBe(true)
    expect(content.some((p) => p.endsWith(`${'/'}history`)), seen.join('\n')).toBe(true)
    expect(content.some((p) => /[\\/]tmp[\\/]dvitest-/.test(p)), seen.join('\n')).toBe(true)
    expect(existsSync(join(queue, 'admits.jsonl'))).toBe(true)
    expect(content.filter((p) => under(p, queue))).toEqual([])
  })

  it('the cache IS the queue folder: no transport call, one line names the two settings, and nothing is staged there', async () => {
    const dir = freshRemote()
    const both = join(dir, 'both')
    const r = await runRemote(dir, { args: ['tests/b.test.mjs'], env: { DVITEST_CACHE_DIR: both, DVITEST_QUEUE_DIR: both } })
    expect(r.calls).toEqual([])
    expect(r.output).toMatch(/dvitest: this run stays here — .*DVITEST_CACHE_DIR.*DVITEST_QUEUE_DIR/)
    expect(r.code, r.output).toBe(0)
    expect(existsSync(join(both, 'stage'))).toBe(false)
    expect(existsSync(join(both, 'history'))).toBe(false)
  })

  it("a target's run or history folder inside its queue folder does not load; CONTROL: the default folders load", () => {
    const ssh = (more: Partial<Target>) => load({ name: 'box', transport: 'ssh', host: 'h', ...more })
    expect(ssh({ dir: '.dvitest/queue/runs' })).toThrow(/queue folder/)
    expect(ssh({ gitDir: '~/.dvitest/queue/git' })).toThrow(/queue folder/)
    expect(ssh({ env: { DVITEST_QUEUE_DIR: '/q' }, dir: '/q/runs' })).toThrow(/queue folder/)
    expect(ssh({ env: { DVITEST_QUEUE_DIR: '/q' }, gitDir: '/q' })).toThrow(/queue folder/)
    expect(ssh({})).not.toThrow()
    expect(ssh({ dir: '/elsewhere/runs', env: { DVITEST_QUEUE_DIR: '/q' } })).not.toThrow()
    expect(ssh({ dir: '.dvitest/queue-runs' })).not.toThrow()
  })
})
