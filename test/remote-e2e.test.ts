// Pins remote runs on REAL targets (test/support/targets.ts): the rtest transport against rtest's
// own server scripts in a container, the ssh transport against the same kind of container, and
// the ssh transport against an sshd on this machine (the darwin target on a Mac). DVITEST_E2E
// names the kinds to run; the CI legs set it, so a kind there is never skipped.
// For each kind:
// - cells 2 and 14: the remote result equals the local one (JSON report, exit code); a mutant in
//   the fixture's test is RED on the target, and GREEN reverted.
// - cell 3: no local globalSetup and no local slot; the target ran the globalSetup and holds the
//   slot in its own queue; one local row, `remote: "box"`.
// - cell 6, SEND: an untracked file, a modified tracked file and a link inside arrive (as a link);
//   an ignored `.env` and an ignored folder do not.
//   No canary of what must not arrive is in the run folder or the transport's mirror. CONTROL: the
//   canary of the untracked file IS found (the search works).
// - cells 7 and P2-1: an untracked `.env`, or notes holding a token, keep the run here, and their
//   canary is not on the target; CONTROL: the same `.env` ignored lets the run go, still without it.
// - cell 8, HISTORY: a test that reads git history passes there; CONTROL: with no history, it fails.
// - cell 9, ENV: a listed plain name arrives, an unlisted one does not. ROUND 7: an unlisted LC_
//   variable holding a token (the stock ssh client config sends LANG LC_*) does not; CONTROL: a
//   listed LC_ variable arrives, and with a token value keeps the run here. With no SSH_AUTH_SOCK here,
//   an IdentityAgent in the ssh config still reaches the agent (the fixed list of a child's variables
//   keeps what ssh needs).
// - cell 4: the connection killed after `started` is RED and names the target.
// - cell 5: a target without a required tool is not ready: the run runs here and says why;
//   CONTROL: a tool it has lets the run go.
// - cell 10, HEALTH: a target that does not answer is parked (the park file says until when), and
//   the line says so within answerMs plus 3 s of the moment the probe reached it (the target's ssh
//   wrapper writes that time; the probe hangs past ssh's own bound: only dvitest's bound can end
//   it); a run in that time does not wait for it; after it, it is asked again. CONTROL: a healthy
//   target is not parked. Each step has a budget of its own (a target's start, the run's staging
//   and scan before the probe, and a cold first run have no bound of dvitest's), and names itself;
//   a target that starts after its step ran out is stopped all the same.
// - cell 11, CTRL-C: SIGINT leaves no process of the run on the target within 5 s, and no run
//   folder; CONTROL: the process was alive before.
// - cell 12: the run on the target does not route again.
// - REVIEW ROUND 1, what EXISTS on the target (its run folder, rtest's mirror, and a probe test that
//   runs there): an untracked nested repository, a submodule, a staged never-committed `.env` and a
//   modified tracked `.npmrc` with an `_authToken` each keep the run here (one line names it; the
//   probe never ran there; no canary in the mirror). CONTROL, one run that goes: a staged plain file,
//   a modified plain file and a tracked file an ignore pattern matches arrive with their content; a nested repository inside an ignored
//   folder, an ignored file, and an ignored file with a backslash in its name do not. ROUND 9: a
//   tracked link to a file outside the tree that holds a token keeps the run here, and the token is
//   not on the target.
// - KEEPALIVE: a target that freezes after `started` (the container paused) ends the run RED within
//   the bound health.answerMs gives, naming the target, which is then parked. CONTROL: a quiet test
//   longer than that bound on a target that answers is GREEN. Every ssh the transport starts
//   (rtest's own and the history push included) carries the keepalive options, a connect timeout,
//   and turns off connection sharing: a logging ssh shows them.
// - REVIEW ROUND 2, the history: a `.env` with a token committed then removed (H1), or deleted in
//   the tree only (H2), neither pushed: the run goes and the token is in NO object of the target's
//   history repositories (every object is read, not only refs), nor in the run folders or the
//   mirror. CONTROLS: with the remote ref at HEAD the same commits arrive as history; with
//   `history: false` the run goes and the token is not there. A history repository of an older
//   layout is rebuilt (an object it held is gone); CONTROL: one of this layout is kept. On a branch
//   with two changed files the target sees the same `origin/main...HEAD` diff as here, origin/main
//   at the real remote sha, and the snapshot's fixed identity; the unpushed commit is not there.
// - REVIEW ROUND 3, the push reads nothing of the user's repository: an unpushed annotated tag on
//   the remote commit with `push.followTags=true` in the repository config, and a `pre-push` and a
//   `reference-transaction` hook: no object on the target holds the tag's canary or tagger, no
//   hook ran, and the user's `.git` has no new file and no new ref. CONTROL: the same search finds
//   the remote sha the run pushed.
// - REVIEW ROUND 2, SHARED CONNECTIONS: the user's ssh config shares connections (ControlMaster
//   auto, ControlPersist) and a master with no keepalive was made first. A target that freezes
//   after the start still ends the run RED within the bound and is parked (K1); one that freezes
//   just before the history push, or before the tree's sync (rsync; rtest's sync), moves the run
//   here within the bound. CONTROL: the freeze cell with no master (above).
// - A target script killed by SIGKILL prints no variable value here, and no run prints one.
// - REVIEW ROUND 5: under umask 022, while a run is away, no folder dvitest made has a group or
//   other bit: here the cache folder (stage, staged tree, history store) and the temp folders; on
//   the target the runs folder or rtest's run copy and mirror, the run's `.git`, and the history
//   repositories (the queue folder is left out: it may be shared on purpose). CONTROL: the walks
//   saw the staged tree, the store, the run's tree, its `.git` and a history repository, and the
//   test there read the sent data. No folder either walk saw is under the queue folder here or there
//   (the cache and the queue folder here are under one parent).
// - REVIEW ROUND 6: the user's own ssh words that would share a connection (`-S <path>` to a master
//   with no keepalive made first; `-o ControlPath=`, `ServerAliveInterval=0`): the config does not
//   load, the message names the word, and no canary of the tree is on the target. A config file that
//   shares connections (`-F`, as `~/.ssh/config` is read) still loads, and its freeze ends RED within
//   the bound (round 2, K1).
// - REVIEW ROUND 11, THE TARGET'S TREE IS THE TREE THAT WAS SENT: a tracked `.rtestignore` that
//   names the snapshots (rtest leaves them out and deletes them from its mirror; the missing
//   snapshot would be WRITTEN there, green, while here is red): it goes, RED there as here (round 21:
//   rtest is given the folder that holds the tree, so it reads no .rtestignore of the tree). A test
//   changed to red with the same size and its time put back, after a first run filled rtest's
//   mirror: RED, never green. CONTROLS: no `.rtestignore`, the run goes, RED there as here; the same
//   steps with the file written again unchanged, the run goes, GREEN.
// - REVIEW ROUND 12, A WARM SLOT: two runs one after the other from the same staged folder, the
//   first one's install writing ignored outputs (a build folder, a generated module a test
//   imports): both go and are green. rtest copies its mirror into a fresh run folder per run (and
//   deletes what it leaves out from the mirror); the ssh transport syncs into a fresh folder per run.
// - REVIEW ROUND 4 (ssh-container only: it needs the image): a repository another user owns that
//   root's git trusts through `safe.directory` goes (a snapshot, a push from the store); CONTROL:
//   with no entry, git refuses it and the reason names the dubious ownership.
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { cleanupFixtures, REPO, tempDir } from './support/fixture.js'
import { freshE2E, INSTALL, runE2E, startE2E, writeE2EConfig, type E2ERun, type E2ESpec } from './support/e2e.js'
import { git } from './support/remote.js'
import { startTarget, targetImage, wanted, type E2ETarget, type Kind } from './support/targets.js'
import { parkKey } from '../src/remote/health.js'
import { targetReceivePack } from '../src/remote/transports.js'
import type { Target } from '../src/remote/types.js'

// the folder modes are measured under the umask most machines have
const savedUmask = process.umask(0o022)
afterAll(() => {
  process.umask(savedUmask)
  cleanupFixtures()
})

const kinds = wanted()
const GREEN = ['tests/b.test.mjs', 'tests/c.test.mjs']
const read = (f: string) => readFileSync(f, 'utf8')
/** The run went to the target and its result was merged here: the line, no globalSetup here,
 *  and the one remote row. (A run that moved back here also prints the sending line.) */
const wentAway = (r: E2ERun, to = 'box', rows = 1) => {
  expect(r.output).toContain(`to target "${to}"`)
  expect(r.globalSetup, r.output).toBe(0)
  // the journal of the fixture's queue: one remote row per run that went (`rows` runs of it so far)
  expect(r.admits.filter((a) => a.remote === to), r.output).toHaveLength(rows)
}
/** The report without vitest's own stack frames: here vitest is linked from this repo, on the
 *  target it is installed in the tree, so only those frames' paths differ. */
const noVitestFrames = (v: unknown): unknown =>
  JSON.parse(JSON.stringify(v), (_k, x) => (typeof x === 'string' ? x.split('\n').filter((l) => !/node_modules\/vitest\/dist\//.test(l)).join('\n') : x))

describe.skipIf(kinds.length === 0)('remote e2e (DVITEST_E2E)', () => {
  describe.each(kinds)('%s', (kind: Kind) => {
    let t: E2ETarget
    beforeAll(async () => {
      t = await startTarget(kind)
    }, 300_000)
    afterAll(() => t?.stop())

    const fresh = (spec: E2ESpec = {}) => freshE2E(t, spec)
    /** The key the park file holds the target under (its destination), with `over` merged in as the
     *  config does. */
    const keyOf = (over: Record<string, unknown> = {}) => parkKey({ ...t.target, ...over } as unknown as Target)
    /** The transport's own copy of trees (rtest's mirror) and the run folders, on the target. */
    const stores = () => (kind === 'rtest' ? '/work/sources /work/runs' : kind === 'ssh-container' ? '/home/runner/dv-runs' : String((t.target as { dir: string }).dir))
    /** Where the pushed history is kept on the target: every repository in it is searched. */
    const histories = () => (kind === 'rtest' ? '/work/caches/dvitest/git' : kind === 'ssh-container' ? '/home/runner/.dvitest/git' : dirname(String((t.target as { gitDir: string }).gitDir)))
    /** How many lines of the objects of repository `g` (every object, reachable or not) hold `canary`. */
    const inRepo = (g: string, canary: string) =>
      Number(t.sh(`git --git-dir=${g} cat-file --batch-all-objects --batch 2>/dev/null | grep -a -c -- ${canary} || true`).trim() || '0')
    /** The same, over every history repository on the target. */
    const inHistory = (canary: string) =>
      Number(t.sh(`for g in $(find ${histories()} -maxdepth 1 -name '*.git' 2>/dev/null); do git --git-dir="$g" cat-file --batch-all-objects --batch 2>/dev/null; done | grep -a -c -- ${canary} || true`).trim() || '0')
    /** Where `canary` is on the target: the run folders, the transport's mirror, and every object of
     *  the history repositories (`history` when it is there). */
    const found = (canary: string) =>
      [t.sh(`grep -rl --exclude-dir=node_modules -- ${canary} ${stores()} 2>/dev/null || true`).trim(), inHistory(canary) > 0 ? 'history' : ''].filter(Boolean).join('\n')

    it('cells 2 and 14: the same result as here; a mutant is red there, and green reverted', async () => {
      const dir = fresh()
      const here = await runE2E(dir, [], { DVITEST_TARGET: '' })
      const away = await runE2E(dir)
      expect(away.output).toMatch(/dvitest: sending 3 test files to target "box"/)
      expect(here.code).toBe(1)
      expect(here.globalSetup).toBe(1)
      wentAway(away)
      expect(away.code).toBe(1)
      expect(noVitestFrames(away.json)).toEqual(noVitestFrames(here.json))
      // CONTROL: the comparison sees a difference (a remote run with -t is not the full run)
      const some = await runE2E(dir, ['-t', 'passes'])
      expect(noVitestFrames(some.json)).not.toEqual(noVitestFrames(here.json))
      const f = join(dir, 'tests', 'b.test.mjs')
      const orig = read(f)
      writeFileSync(f, orig.replace('expect(true).toBe(true)', 'expect(true).toBe(false)'))
      const red = await runE2E(dir, GREEN)
      expect(red.code, red.output).toBe(1)
      expect(red.globalSetup).toBe(0)
      writeFileSync(f, orig)
      const green = await runE2E(dir, GREEN)
      expect(green.code, green.output).toBe(0)
      expect(green.globalSetup).toBe(0)
      expect(green.output).toMatch(/dvitest: sending 2 test files .*to target "box"/)
    })

    it('cell 3: no globalSetup and no slot here; the target ran both; one remote row here', async () => {
      const gs = `${t.scratch}/gs-${Date.now()}`
      const dir = fresh({ target: { env: { DVT_GS: gs } } })
      const before = t.sh(`cat ${t.queue}/admits.jsonl 2>/dev/null | wc -l`).trim()
      const r = await runE2E(dir, GREEN)
      expect(r.code, r.output).toBe(0)
      expect(r.globalSetup).toBe(0)
      expect(t.sh(`cat ${gs}`).trim().split('\n')).toHaveLength(1)
      expect(r.admits).toHaveLength(1)
      expect(r.admits[0]).toMatchObject({ remote: 'box', specs: 2 })
      expect(r.admits[0].slot).toBeUndefined()
      expect(r.holds).toEqual([])
      const rows = t.sh(`tail -n +${Number(before) + 1} ${t.queue}/admits.jsonl`).trim().split('\n').map((l) => JSON.parse(l))
      expect(rows).toMatchObject([{ slot: 'normal', specs: 2 }])
    })

    it('cell 6: what arrives, what does not, and no canary of the rest in the run folder or the mirror', async () => {
      const id = Math.random().toString(16).slice(2, 10)
      const C = { untracked: `c4u${id}`, modified: `c4m${id}`, env: `c4e${id}`, ignoredDir: `c4i${id}` }
      const dir = fresh()
      writeFileSync(join(dir, '.gitignore'), `${read(join(dir, '.gitignore'))}.env\n`)
      git(dir, 'commit', '-qam', 'ignore .env')
      git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
      mkdirSync(join(dir, 'notes'))
      writeFileSync(join(dir, 'notes', 'untracked.txt'), `${C.untracked}\n`)
      writeFileSync(join(dir, 'tests', 'b.test.mjs'), `${read(join(dir, 'tests', 'b.test.mjs'))}// ${C.modified}\n`)
      writeFileSync(join(dir, '.env'), `X=${C.env}\n`)
      mkdirSync(join(dir, 'ignored'))
      writeFileSync(join(dir, 'ignored', 'file.txt'), `${C.ignoredDir}\n`)
      symlinkSync('notes/untracked.txt', join(dir, 'link-in'))
      // the probe names each canary REVERSED, so its own text never matches a search for one
      const rev = (x: string) => JSON.stringify([...x].reverse().join(''))
      const un = (x: string) => `${rev(x)}.split('').reverse().join('')`
      writeFileSync(
        join(dir, 'tests', 'probe.test.mjs'),
        `import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
it('the tree is as sent', () => {
  expect(readFileSync('notes/untracked.txt', 'utf8')).toContain(${un(C.untracked)})
  expect(readFileSync('tests/b.test.mjs', 'utf8')).toContain(${un(C.modified)})
  expect(lstatSync('link-in').isSymbolicLink()).toBe(true)
  expect(readFileSync('link-in', 'utf8')).toContain(${un(C.untracked)})
  expect(existsSync('.env')).toBe(false)
  expect(existsSync('ignored')).toBe(false)
  for (const c of [${un(C.env)}, ${un(C.ignoredDir)}]) {
    const hits = execFileSync('bash', ['-c', 'grep -rl --exclude-dir=node_modules --exclude-dir=.git -- "$0" . || true', c], { encoding: 'utf8' }).trim()
    expect(hits, c).toBe('')
  }
  // CONTROL: the same search finds the canary that was sent
  const sent = execFileSync('bash', ['-c', 'grep -rl --exclude-dir=node_modules --exclude-dir=.git -- "$0" . || true', ${un(C.untracked)}], { encoding: 'utf8' }).trim()
  expect(sent).toBe('./notes/untracked.txt')
})
`,
      )
      const r = await runE2E(dir, ['tests/probe.test.mjs'])
      expect(r.code, r.output).toBe(0)
      wentAway(r)
      for (const c of [C.env, C.ignoredDir]) expect(found(c), c).toBe('')
      // CONTROL: the search finds what was sent (rtest keeps its mirror; the ssh transport keeps
      // nothing, so there the probe test's own search is the control)
      if (kind === 'rtest') expect(found(C.untracked)).not.toBe('')
    })

    it('cell 7: an untracked .env keeps the run here, and its canary never reaches the target', async () => {
      const c = `c4env${Math.random().toString(16).slice(2, 10)}`
      const dir = fresh()
      writeFileSync(join(dir, '.env'), `X=${c}\n`)
      const r = await runE2E(dir, GREEN)
      // the canary first: what matters is that it never reached the run folder or the mirror
      expect(found(c), 'the canary is on the target').toBe('')
      expect(r.code, r.output).toBe(0)
      expect(r.output).toMatch(/this run stays here, not on target "box" — .*\.env \(name: \.env\)/)
      expect(r.output).not.toContain(c)
      // CONTROL: the same file ignored: the run goes, and the file still does not
      writeFileSync(join(dir, '.gitignore'), `${read(join(dir, '.gitignore'))}.env\n`)
      const away = await runE2E(dir, GREEN)
      expect(away.code, away.output).toBe(0)
      expect(away.globalSetup, away.output).toBe(0)
      expect(found(c)).toBe('')
    })

    it('P2-1: untracked notes holding a token keep the run here; without it, the run goes', async () => {
      const token = ['gh', 'p_', 'E2e4E2e4E2e4E2e4E2e4E2e4E2e4E2e4E2e4'].join('')
      const dir = fresh()
      writeFileSync(join(dir, 'notes.md'), `${token}\n`)
      const r = await runE2E(dir, GREEN)
      expect(found(token), 'the token is on the target').toBe('')
      expect(r.code, r.output).toBe(0)
      expect(r.output).toMatch(/notes\.md \(content: GitHub token\)/)
      expect(r.output).not.toContain(token)
      writeFileSync(join(dir, 'notes.md'), 'nothing here\n')
      const away = await runE2E(dir, GREEN)
      wentAway(away)
    })

    it('cell 8: a test that reads git history passes there; with no history it fails', async () => {
      const test = `import { execFileSync } from 'node:child_process'
import { expect, it } from 'vitest'
const git = (...a) => execFileSync('git', a, { encoding: 'utf8' }).trim()
it('reads the history', () => {
  // HEAD is the snapshot of what was sent (this file is not committed), on the remote branch
  expect(git('log', '-1', '--format=%s', 'origin/main')).toBe('fixture')
  expect(git('rev-parse', 'HEAD^')).toBe(git('rev-parse', 'origin/main'))
  expect(git('rev-parse', '--abbrev-ref', 'HEAD')).toBe('main')
})
`
      const dir = fresh()
      writeFileSync(join(dir, 'tests', 'history.test.mjs'), test)
      const r = await runE2E(dir, ['tests/history.test.mjs'])
      expect(r.code, r.output).toBe(0)
      wentAway(r)
      writeE2EConfig(dir, t, { target: { history: false } })
      const none = await runE2E(dir, ['tests/history.test.mjs'])
      expect(none.globalSetup, none.output).toBe(0)
      expect(none.code).toBe(1)
    })

    it('cell 9: a listed plain name arrives; an unlisted one does not', async () => {
      const dir = fresh({ opts: { env: ['C4_PLAIN'] } })
      writeFileSync(
        join(dir, 'tests', 'env.test.mjs'),
        `import { expect, it } from 'vitest'
it('sees the listed names only', () => {
  expect(process.env.C4_PLAIN).toBe('plain-value')
  expect(process.env.C4_UNLISTED).toBeUndefined()
})
`,
      )
      const r = await runE2E(dir, ['tests/env.test.mjs'], { C4_PLAIN: 'plain-value', C4_UNLISTED: 'u' })
      expect(r.code, r.output).toBe(0)
      wentAway(r)
      // no value is printed here or journaled (a job line of the target's shell would show it)
      expect(r.output).not.toContain('plain-value')
      expect(JSON.stringify(r.admits)).not.toContain('plain-value')
    })

    it('round 7, B: an unlisted LC_ variable holding a token (the stock ssh client config sends LANG LC_*) is not on the target; CONTROL: one listed in env arrives, and with a token value keeps the run here', async () => {
      const token = ['gh', 'p_', `Lc9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1Qq0${Math.random().toString(16).slice(2, 8)}`].join('')
      const dir = fresh({ opts: { env: ['LC_C4_PLAIN'] } })
      writeFileSync(
        join(dir, 'tests', 'env.test.mjs'),
        `import { expect, it } from 'vitest'
it('sees the listed names only', () => {
  expect(process.env.LC_C4_UNLISTED).toBeUndefined()
  expect(process.env.LC_C4_PLAIN).toBe('plain-value')
})
`,
      )
      const r = await runE2E(dir, ['tests/env.test.mjs'], { LC_C4_PLAIN: 'plain-value', LC_C4_UNLISTED: token })
      expect(r.code, r.output).toBe(0)
      wentAway(r)
      const kept = await runE2E(dir, ['tests/env.test.mjs'], { LC_C4_PLAIN: token })
      expect(kept.output).toMatch(/this run stays here, not on target "box" — a variable's value looks like a credential: LC_C4_PLAIN \(/)
      // the run is the local one, whose own test prints what it compared; dvitest's lines name no value
      expect(kept.output.split('\n').filter((l) => l.startsWith('dvitest:')).join('\n')).not.toContain(token.slice(0, 12))
    })

    it('round 7, B: with no SSH_AUTH_SOCK here, an IdentityAgent in the ssh config (-F) still reaches the agent, and the run goes', async () => {
      const words = (t.target as { ssh: string[] }).ssh
      const key = words[words.indexOf('-i') + 1]!
      const here = tempDir()
      const sock = join(here, 'agent.sock')
      const started = execFileSync('ssh-agent', ['-a', sock, '-s'], { encoding: 'utf8' })
      const pid = Number(/SSH_AGENT_PID=(\d+)/.exec(started)?.[1])
      try {
        execFileSync('ssh-add', ['-q', key], { env: { PATH: process.env.PATH, SSH_AUTH_SOCK: sock }, stdio: 'ignore' })
        // only the public key is named: the private key can come from the agent alone
        const cfg = join(here, 'ssh_config')
        writeFileSync(cfg, `Host *\n  IdentityAgent "${sock}"\n  IdentityFile "${key}.pub"\n  IdentitiesOnly yes\n`)
        const port = words[words.indexOf('-p') + 1]!
        const ssh = [words[0]!, '-p', port, '-F', cfg, '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'LogLevel=ERROR']
        const dir = fresh({ target: { ssh } })
        const r = await runE2E(dir, GREEN, { SSH_AUTH_SOCK: undefined } as unknown as Record<string, string>)
        expect(r.code, r.output).toBe(0)
        wentAway(r)
      } finally {
        if (pid > 0) process.kill(pid, 'SIGTERM')
      }
    })

    it('cell 5: a required tool missing: not ready, the run runs here and says why; CONTROL: a tool it has', async () => {
      const dir = fresh({ opts: { requires: { tools: ['dvitest-no-such-tool'] } } })
      const r = await runE2E(dir, GREEN)
      expect(r.code, r.output).toBe(0)
      expect(r.output).toContain('target "box" could not start the run (not ready: dvitest-no-such-tool is not on the PATH)')
      expect(r.globalSetup).toBe(1)
      writeE2EConfig(dir, t, { opts: { requires: { tools: ['git'] } } })
      const ok = await runE2E(dir, GREEN)
      expect(ok.code, ok.output).toBe(0)
      expect(ok.globalSetup).toBe(0)
    })

    it('cell 12: the run on the target does not route again', async () => {
      const dir = fresh({ target: { env: { DVITEST_TARGET: 'box' } } })
      const r = await runE2E(dir, GREEN)
      expect(r.code, r.output).toBe(0)
      expect(r.output.match(/dvitest: sending/g)).toHaveLength(1)
      wentAway(r)
      expect(r.output).not.toContain('this run stays here')
    })

    // REVIEW ROUND 1: what exists on the target, class by class
    const rid = () => Math.random().toString(16).slice(2, 10)
    const GHTOK = () => ['gh', 'p_', `E2e4E2e4E2e4E2e4E2e4E2e4E2e4E2${rid().slice(0, 6)}`].join('')
    const NPMTOK = () => ['np', 'm_', `E2e4E2e4E2e4E2e4E2e4E2e4E2e4${rid()}`].join('')
    const commitAll = (dir: string, msg: string) => {
      git(dir, 'add', '-A')
      git(dir, 'commit', '-q', '-m', msg)
      git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    }
    /** A fixture whose `tests/seen.test.mjs` writes one line on the TARGET only: the run went. */
    const withSeen = () => {
      const seen = `${t.scratch}/seen-${rid()}`
      const dir = fresh({ target: { env: { DVT_SEEN: seen } } })
      writeFileSync(
        join(dir, 'tests', 'seen.test.mjs'),
        `import { appendFileSync } from 'node:fs'
import { it } from 'vitest'
it('marks a target run', () => { if (process.env.DVITEST_ROLE === 'target') appendFileSync(process.env.DVT_SEEN, 'seen\\n') })
`,
      )
      commitAll(dir, 'seen')
      return { dir, seen: () => t.sh(`cat ${seen} 2>/dev/null || true`).trim() }
    }
    const stays = async (dir: string, seen: () => string, line: RegExp, canaries: string[]) => {
      const r = await runE2E(dir, [...GREEN, 'tests/seen.test.mjs'])
      for (const c of canaries) expect(found(c), `${c} is on the target`).toBe('')
      expect(seen(), 'the run went to the target').toBe('')
      expect(r.output).toMatch(line)
      for (const c of canaries) expect(r.output).not.toContain(c)
      expect(r.code, r.output).toBe(0)
      expect(r.globalSetup).toBe(1)
    }
    const innerRepo = (at: string, c: string) => {
      mkdirSync(at, { recursive: true })
      git(at, 'init', '-q')
      writeFileSync(join(at, 'x.js'), 'export const x = 1\n')
      writeFileSync(join(at, '.gitignore'), '/.env\n')
      git(at, 'add', '.')
      git(at, 'commit', '-q', '-m', 'inner')
      writeFileSync(join(at, '.env'), `X=${c}a\n`)
      mkdirSync(join(at, 'conf'))
      writeFileSync(join(at, 'conf', '.env'), `X=${c}b\n`)
    }

    it('round 1, P1-1: an untracked nested repository keeps the run here, and nothing of it is on the target', async () => {
      const c = `e2n${rid()}`
      const { dir, seen } = withSeen()
      innerRepo(join(dir, 'vendor', 'lib'), c)
      await stays(dir, seen, /dvitest: this run stays here.*vendor\/lib/, [`${c}a`, `${c}b`])
    })

    it('round 1, P1-1: a submodule keeps the run here, and nothing of it is on the target', async () => {
      const c = `e2s${rid()}`
      const up = tempDir()
      git(up, 'init', '-q')
      writeFileSync(join(up, 'x.js'), 'export const x = 1\n')
      writeFileSync(join(up, '.gitignore'), '/.env\n')
      git(up, 'add', '.')
      git(up, 'commit', '-q', '-m', 'up')
      const { dir, seen } = withSeen()
      git(dir, '-c', 'protocol.file.allow=always', 'submodule', '-q', 'add', up, 'vendor/lib')
      commitAll(dir, 'sub')
      writeFileSync(join(dir, 'vendor', 'lib', '.env'), `X=${c}a\n`)
      mkdirSync(join(dir, 'vendor', 'lib', 'conf'))
      writeFileSync(join(dir, 'vendor', 'lib', 'conf', '.env'), `X=${c}b\n`)
      await stays(dir, seen, /dvitest: this run stays here.*vendor\/lib/, [`${c}a`, `${c}b`])
    })

    it('round 1, P1-2: a staged, never-committed .env keeps the run here', async () => {
      const c = `e2st${rid()}`
      const { dir, seen } = withSeen()
      writeFileSync(join(dir, '.env'), `X=${c}\n`)
      git(dir, 'add', '.env')
      await stays(dir, seen, /\.env \(name: \.env\)/, [c])
    })

    it('round 1, P2-5: a modified tracked .npmrc with an _authToken keeps the run here', async () => {
      const tok = NPMTOK()
      const { dir, seen } = withSeen()
      writeFileSync(join(dir, '.npmrc'), 'fund=false\n')
      commitAll(dir, 'npmrc')
      writeFileSync(join(dir, '.npmrc'), `fund=false\n//registry.npmjs.org/:_authToken=${tok}\n`)
      await stays(dir, seen, /\.npmrc \(name: \.npmrc\)/, [tok])
    })

    it('round 9: a tracked link to a file outside the tree that holds a token keeps the run here, and the token is not on the target', async () => {
      const tok = GHTOK()
      const { dir, seen } = withSeen()
      const outside = tempDir()
      writeFileSync(join(outside, 'far.txt'), `${tok}\n`)
      symlinkSync(join(outside, 'far.txt'), join(dir, 'link-tok'))
      commitAll(dir, 'a link out of the tree')
      await stays(dir, seen, /dvitest: this run stays here — a sent link does not keep to the link rule.*: link-tok \(absolute\)\./, [tok])
    })

    it('round 1, CONTROL: what goes arrives; what is ignored does not', async () => {
      const C = { staged: `e2sp${rid()}`, modified: `e2md${rid()}`, nested: `e2ni${rid()}`, log: `e2lg${rid()}`, bs: `e2bs${rid()}`, kept: `e2kp${rid()}` }
      const { dir, seen } = withSeen()
      writeFileSync(join(dir, 'config.ini'), 'name=x\n')
      // a TRACKED file that an ignore pattern matches (added with -f): it is sent like any other
      writeFileSync(join(dir, 'kept.log'), `${C.kept}\n`)
      git(dir, 'add', '-f', 'kept.log')
      commitAll(dir, 'config and a forced file')
      writeFileSync(join(dir, 'config.ini'), `name=${C.modified}\n`)
      writeFileSync(join(dir, 'staged.txt'), `${C.staged}\n`)
      git(dir, 'add', 'staged.txt')
      innerRepo(join(dir, 'ignored', 'wt'), C.nested)
      writeFileSync(join(dir, 'debug.log'), `${C.log}\n`)
      writeFileSync(join(dir, 'a\\b.log'), `${C.bs}\n`)
      const rev = (x: string) => JSON.stringify([...x].reverse().join(''))
      const un = (x: string) => `${rev(x)}.split('').reverse().join('')`
      writeFileSync(
        join(dir, 'tests', 'probe.test.mjs'),
        `import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
it('the tree is as sent', () => {
  expect(readFileSync('staged.txt', 'utf8')).toContain(${un(C.staged)})
  expect(readFileSync('config.ini', 'utf8')).toContain(${un(C.modified)})
  expect(readFileSync('kept.log', 'utf8')).toContain(${un(C.kept)})
  expect(existsSync('ignored')).toBe(false)
  expect(existsSync('debug.log')).toBe(false)
  expect(existsSync('a\\\\b.log')).toBe(false)
  for (const c of [${un(`${C.nested}a`)}, ${un(`${C.nested}b`)}, ${un(C.log)}, ${un(C.bs)}]) {
    const hits = execFileSync('bash', ['-c', 'grep -rl --exclude-dir=node_modules --exclude-dir=.git -- "$0" . || true', c], { encoding: 'utf8' }).trim()
    expect(hits, c).toBe('')
  }
})
`,
      )
      const r = await runE2E(dir, ['tests/probe.test.mjs', 'tests/seen.test.mjs'])
      expect(r.code, r.output).toBe(0)
      wentAway(r)
      expect(seen()).toBe('seen')
      for (const c of [`${C.nested}a`, `${C.nested}b`, C.log, C.bs]) expect(found(c), c).toBe('')
      // CONTROL: the search finds what was sent (rtest keeps its mirror; the ssh transport keeps
      // nothing, so there the probe's own checks are the control)
      if (kind === 'rtest') expect(found(C.staged)).not.toBe('')
    })

    const QUIET = (pids: string, ms: number) => `import { appendFileSync } from 'node:fs'
import { it } from 'vitest'
it('is quiet', async () => {
  appendFileSync(${JSON.stringify(pids)}, process.pid + '\\n')
  await new Promise((r) => setTimeout(r, ${ms}))
}, 120_000)
`
    const waitPid = async (pids: string, out: () => string) => {
      const until = Date.now() + 180_000
      while (t.sh(`head -1 ${pids} 2>/dev/null || true`).trim() === '' && Date.now() < until) await new Promise((r) => setTimeout(r, 300))
      expect(out()).toContain('dvitest: started')
    }

    it('round 1, P1-3: a target that freezes after the start ends the run RED within the bound, names it, and parks it', async () => {
      // answerMs 6 s: a keepalive every 2 s, 3 missed answers end the connection (6 to 8 s)
      const pids = `${t.scratch}/pids-freeze-${rid()}`
      const dir = fresh({ opts: { health: { answerMs: 6_000 } } })
      writeFileSync(join(dir, 'tests', 'quiet.test.mjs'), QUIET(pids, 30_000))
      const s = startE2E(dir, ['tests/quiet.test.mjs'], {}, 120_000)
      let pid = ''
      try {
        await waitPid(pids, s.output)
        pid = t.sh(`head -1 ${pids}`).trim()
        t.pause!()
        const t0 = Date.now()
        const r = await s.done
        const took = Date.now() - t0
        expect(r.code).not.toBe(0)
        expect(r.output).toMatch(/dvitest: target "box": .*the run is RED/)
        expect(took, r.output).toBeLessThan(20_000)
        const parked = JSON.parse(readFileSync(join(dir, 'cache', 'parked.json'), 'utf8'))
        expect(parked[keyOf()]).toBeGreaterThan(Date.now())
      } finally {
        t.unpause!()
        // the frozen run ends on the target by itself (its test, or its session's end): wait for
        // it, so the next cells find the target as it was
        const until = Date.now() + 90_000
        while (pid !== '' && alive(pid) && Date.now() < until) await new Promise((r) => setTimeout(r, 500))
      }
    })

    it('round 1, P1-3 CONTROL: a quiet test longer than that bound, on a target that answers, is GREEN', async () => {
      const pids = `${t.scratch}/pids-quiet-${rid()}`
      const dir = fresh({ opts: { health: { answerMs: 6_000 } } })
      writeFileSync(join(dir, 'tests', 'quiet.test.mjs'), QUIET(pids, 15_000))
      const r = await runE2E(dir, ['tests/quiet.test.mjs'])
      expect(r.code, r.output).toBe(0)
      wentAway(r)
    })

    it('round 1, P1-3: every ssh the transport starts carries the keepalive options (rtest: through its own ssh)', async () => {
      const here = tempDir()
      const log = join(here, 'ssh.log')
      const wrapper = join(here, 'logssh')
      // one line per call (a script argument's newlines become spaces)
      writeFileSync(wrapper, `#!/bin/sh\n{ printf '%s' "$*" | tr '\\n' ' '; echo; } >> ${JSON.stringify(log)}\nexec ssh "$@"\n`)
      chmodSync(wrapper, 0o755)
      const words = (t.target as { ssh: string[] }).ssh
      const dir = fresh({ opts: { health: { answerMs: 9_000 } }, target: { ssh: [wrapper, ...words.slice(1)] } })
      const r = await runE2E(dir, GREEN)
      expect(r.code, r.output).toBe(0)
      wentAway(r)
      const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean)
      // the probe, the history, the tree and the run: at least four
      expect(calls.length).toBeGreaterThanOrEqual(4)
      for (const c of calls) {
        expect(c).toContain('ServerAliveInterval=3')
        expect(c).toContain('ServerAliveCountMax=3')
        // round 2, P1-C: never a connection shared by the user's config, and a bounded connect
        expect(c).toContain('ControlMaster=no')
        expect(c).toContain('ControlPath=none')
        expect(c).toContain('ConnectTimeout=9')
      }
      // the history push went through it too
      expect(calls.some((c) => c.includes(targetReceivePack(false)))).toBe(true)
      // rtest's own sync and run went through it too
      if (kind === 'rtest') {
        expect(calls.some((c) => c.includes('rtest-sync'))).toBe(true)
        expect(calls.some((c) => c.includes('rtest-exec'))).toBe(true)
      }
    })

    it('round 1, P3-a: a target script killed by SIGKILL prints no variable value here', async () => {
      const value = `e2kill${rid()}`
      const dir = fresh({ opts: { env: ['C4_PLAIN'] } })
      writeFileSync(
        join(dir, 'tests', 'kill.test.mjs'),
        `import { execFileSync } from 'node:child_process'
import { it } from 'vitest'
const up = (pid) => Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).trim())
it('kills the script that runs vitest', async () => {
  if (process.env.DVITEST_ROLE !== 'target') return
  // this worker -> vitest -> the run's script
  process.kill(up(process.ppid), 'SIGKILL')
  await new Promise((r) => setTimeout(r, 2_000))
})
`,
      )
      const r = await runE2E(dir, ['tests/kill.test.mjs'], { C4_PLAIN: value })
      expect(r.output).toContain('dvitest: started')
      expect(r.output).not.toContain(value)
    })

    // REVIEW ROUND 2: the history a target gets, and ssh connections shared by the user's config
    const onRemote = (dir: string) => git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    /** H1: a .env with a token committed, then removed and committed; nothing pushed. */
    const h1 = (dir: string, tok: string) => {
      writeFileSync(join(dir, '.env'), `X=${tok}\n`)
      git(dir, 'add', '.env')
      git(dir, 'commit', '-q', '-m', 'oops')
      git(dir, 'rm', '-q', '.env')
      git(dir, 'commit', '-q', '-m', 'remove it')
    }

    it('round 2, P1-A H1: a .env committed, then removed, neither pushed: the run goes, and the token is nowhere on the target, its history included', async () => {
      const tok = GHTOK()
      const dir = fresh()
      h1(dir, tok)
      const r = await runE2E(dir, GREEN)
      expect(r.code, r.output).toBe(0)
      wentAway(r)
      expect(found(tok), 'the token is on the target').toBe('')
      expect(r.output).not.toContain(tok)
    })

    it('round 2, P1-A H2: a .env committed and not pushed, deleted in the tree only: the token is nowhere on the target', async () => {
      const tok = GHTOK()
      const dir = fresh()
      writeFileSync(join(dir, '.env'), `X=${tok}\n`)
      git(dir, 'add', '.env')
      git(dir, 'commit', '-q', '-m', 'oops')
      rmSync(join(dir, '.env'))
      const r = await runE2E(dir, GREEN)
      expect(r.code, r.output).toBe(0)
      wentAway(r)
      expect(found(tok), 'the token is on the target').toBe('')
    })

    it('round 2, P1-A CONTROL: the same commits with the remote ref at HEAD go, and arrive as history', async () => {
      const tok = GHTOK()
      const dir = fresh()
      h1(dir, tok)
      onRemote(dir)
      const r = await runE2E(dir, GREEN)
      expect(r.code, r.output).toBe(0)
      wentAway(r)
      expect(inHistory(tok), 'a file on the remote ref is in the history').toBeGreaterThan(0)
    })

    it('round 2, P1-A CONTROL: with history: false the run goes, and the token is not on the target', async () => {
      const tok = GHTOK()
      const dir = fresh({ target: { history: false } })
      h1(dir, tok)
      const r = await runE2E(dir, GREEN)
      expect(r.code, r.output).toBe(0)
      wentAway(r)
      expect(found(tok)).toBe('')
    })

    it('round 2: a history repository of an older layout is rebuilt, and an object it held is gone; CONTROL: one of this layout is kept', async () => {
      const g = `${t.scratch}/old-${rid()}.git`
      const old = `e2old${rid()}`
      t.sh(`git init -q --bare ${g} && printf '%s\\n' ${old} | git --git-dir=${g} hash-object -w --stdin >/dev/null`)
      expect(inRepo(g, old), 'CONTROL: the search finds the object').toBeGreaterThan(0)
      const dir = fresh({ target: { gitDir: g } })
      const r = await runE2E(dir, GREEN)
      expect(r.code, r.output).toBe(0)
      wentAway(r)
      expect(inRepo(g, old), 'the old object is still on the target').toBe(0)
      // CONTROL: a repository of this layout is kept from run to run
      const kept = `e2kept${rid()}`
      t.sh(`printf '%s\\n' ${kept} | git --git-dir=${g} hash-object -w --stdin >/dev/null`)
      const again = await runE2E(dir, GREEN)
      expect(again.code, again.output).toBe(0)
      expect(inRepo(g, kept)).toBeGreaterThan(0)
    })

    it('round 2: on a branch with two changed files the target sees the same diff from origin/main, origin/main at the real remote sha (ahead of the merge base), and the snapshot identity; nothing unpushed arrives', async () => {
      const msg = `e2unpushed${rid()}`
      const email = `${msg}@example.com`
      const dir = fresh({ opts: { env: ['DVT_EXPECT', 'DVT_REMOTE'] } })
      writeFileSync(
        join(dir, 'tests', 'diff.test.mjs'),
        `import { execFileSync } from 'node:child_process'
import { expect, it } from 'vitest'
const git = (...a) => execFileSync('git', a, { encoding: 'utf8' }).trim()
it('sees the diff as it is here', () => {
  expect(git('diff', '--name-only', 'origin/main...HEAD').split('\\n').filter(Boolean)).toEqual(process.env.DVT_EXPECT.split(','))
  expect(git('rev-parse', 'origin/main')).toBe(process.env.DVT_REMOTE)
  expect(git('log', '-1', '--format=%an <%ae> %cn <%ce>', 'HEAD')).toBe('dvitest <dvitest@localhost> dvitest <dvitest@localhost>')
})
`,
      )
      commitAll(dir, 'the diff test')
      git(dir, 'checkout', '-q', '-b', 'feat')
      // the remote branch moved on after the branch was made: origin/main is not the merge base
      const moved = git(dir, 'commit-tree', 'origin/main^{tree}', '-p', 'origin/main', '-m', 'the remote moved on').trim()
      git(dir, 'update-ref', 'refs/remotes/origin/main', moved)
      writeFileSync(join(dir, 'docs.txt'), 'docs\n')
      writeFileSync(join(dir, 'tests', 'b.test.mjs'), `${read(join(dir, 'tests', 'b.test.mjs'))}// changed\n`)
      git(dir, 'add', '-A')
      git(dir, '-c', `user.email=${email}`, '-c', 'user.name=unpushed', 'commit', '-q', '-m', msg)
      const expected = git(dir, 'diff', '--name-only', 'origin/main...HEAD').trim().split('\n')
      expect(expected).toEqual(['docs.txt', 'tests/b.test.mjs'])
      const remote = git(dir, 'rev-parse', 'origin/main').trim()
      const r = await runE2E(dir, ['tests/diff.test.mjs'], { DVT_EXPECT: expected.join(','), DVT_REMOTE: remote })
      expect(r.code, r.output).toBe(0)
      wentAway(r)
      expect(inHistory(msg), 'the unpushed commit is on the target').toBe(0)
    })

    /** Every file name under the user's .git, and every ref. */
    const gitState = (dir: string) => {
      const files: string[] = []
      const walk = (d: string) => {
        for (const n of readdirSync(d)) {
          const p = join(d, n)
          if (lstatSync(p).isDirectory()) walk(p)
          else files.push(p.slice(dir.length))
        }
      }
      walk(join(dir, '.git'))
      return { files: files.sort(), refs: git(dir, 'for-each-ref') }
    }

    it('round 3, P1: an unpushed annotated tag on the remote commit with push.followTags=true, and pre-push and reference-transaction hooks: no tag object or tagger on the target, no hook ran, nothing new in the user .git', async () => {
      const canary = `e3tag${rid()}`
      const tagger = `${canary}@corp.example`
      const dir = fresh()
      const remote = git(dir, 'rev-parse', 'origin/main').trim()
      execFileSync('git', ['-c', 'tag.gpgsign=false', 'tag', '-a', 'v9', remote, '-m', `release notes ${canary}`], {
        cwd: dir,
        env: { ...process.env, GIT_COMMITTER_NAME: 'Private Person', GIT_COMMITTER_EMAIL: tagger },
        stdio: 'ignore',
      })
      git(dir, 'config', 'push.followTags', 'true')
      const marks = tempDir()
      for (const h of ['pre-push', 'reference-transaction']) {
        mkdirSync(join(dir, '.git', 'hooks'), { recursive: true })
        writeFileSync(join(dir, '.git', 'hooks', h), `#!/bin/sh\ncat >/dev/null\necho "$@" >> '${join(marks, h)}'\n`)
        chmodSync(join(dir, '.git', 'hooks', h), 0o755)
      }
      writeFileSync(join(dir, 'docs.txt'), `changed ${rid()}\n`)
      const before = gitState(dir)
      const r = await runE2E(dir, GREEN)
      expect(r.code, r.output).toBe(0)
      wentAway(r)
      expect(inHistory(canary), 'the tag is on the target').toBe(0)
      // CONTROL: the search reads the repositories the run pushed to (the remote sha is there)
      expect(inHistory(remote)).toBeGreaterThan(0)
      expect(readdirSync(marks)).toEqual([])
      expect(gitState(dir)).toEqual(before)
    })

    /** The user's ssh config shares one connection (ControlMaster auto, ControlPersist), and a
     *  master was made first, with no keepalive: the shape that ignores a client's keepalive. */
    const sharedMaster = () => {
      const d = mkdtempSync('/tmp/dvt-cm-')
      const cfg = join(d, 'config')
      writeFileSync(cfg, `Host *\n  ControlMaster auto\n  ControlPath ${d}/%C\n  ControlPersist 120\n`)
      const words = (t.target as { ssh: string[] }).ssh
      const ssh = [words[0]!, '-F', cfg, ...words.slice(1)]
      const host = String((t.target as { host: string }).host)
      execFileSync(ssh[0]!, [...ssh.slice(1), '-o', 'BatchMode=yes', '-M', '-N', '-f', host], { stdio: 'ignore' })
      return {
        ssh,
        close: () => {
          try {
            execFileSync(ssh[0]!, [...ssh.slice(1), '-O', 'exit', host], { stdio: 'ignore' })
          } catch {
            /* gone */
          }
          rmSync(d, { recursive: true, force: true })
        },
      }
    }
    const until = async (ok: () => boolean, ms: number, what: string) => {
      const end = Date.now() + ms
      while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 200))
      expect(ok(), what).toBe(true)
    }

    it('round 2, P1-C K1: with a shared connection made first, a target that freezes after the start still ends RED within the bound, and is parked', async () => {
      const master = sharedMaster()
      const pids = `${t.scratch}/pids-k1-${rid()}`
      const dir = fresh({ opts: { health: { answerMs: 6_000 } }, target: { ssh: master.ssh } })
      writeFileSync(join(dir, 'tests', 'quiet.test.mjs'), QUIET(pids, 30_000))
      const s = startE2E(dir, ['tests/quiet.test.mjs'], {}, 90_000)
      let pid = ''
      try {
        await waitPid(pids, s.output)
        pid = t.sh(`head -1 ${pids}`).trim()
        t.pause!()
        const t0 = Date.now()
        const r = await s.done
        const took = Date.now() - t0
        expect(r.output).toMatch(/dvitest: target "box": .*the run is RED/)
        expect(took, r.output).toBeLessThan(20_000)
        const parked = JSON.parse(readFileSync(join(dir, 'cache', 'parked.json'), 'utf8'))
        expect(parked[keyOf({ ssh: master.ssh })]).toBeGreaterThan(Date.now())
      } finally {
        t.unpause!()
        master.close()
        const end = Date.now() + 90_000
        while (pid !== '' && alive(pid) && Date.now() < end) await new Promise((r) => setTimeout(r, 500))
      }
    })

    // each ssh path before the start: the target freezes just before that ssh starts, through a
    // shared connection made first; the run moves here within the bound
    const paths: [string, string][] = [['the history push', targetReceivePack(false)], kind === 'rtest' ? ['rtest\'s sync', 'rtest-sync'] : ['the rsync', 'rsync --server']]
    for (const [what, pattern] of paths) {
      it(`round 2, P1-C: ${what}, through a shared connection, to a target that froze: the run moves here within the bound`, async () => {
        const master = sharedMaster()
        const here = tempDir()
        const want = join(here, 'want')
        const paused = join(here, 'paused')
        const wrapper = join(here, 'pausessh')
        // the pattern is matched as it is (a quoted expansion in a case pattern): the receive-pack line
        // has quotes, `$` and backslashes of its own
        const patternFile = join(here, 'pattern')
        writeFileSync(patternFile, pattern)
        writeFileSync(
          wrapper,
          `#!/bin/sh\npat=$(cat '${patternFile}')\ncase "$*" in *"$pat"*) if [ ! -e '${want}' ]; then : > '${want}'; i=0; while [ ! -e '${paused}' ] && [ $i -lt 600 ]; do sleep 0.1; i=$((i+1)); done; fi ;; esac\nexec ssh "$@"\n`,
        )
        chmodSync(wrapper, 0o755)
        const dir = fresh({ opts: { health: { answerMs: 6_000 } }, target: { ssh: [wrapper, ...master.ssh.slice(1)] } })
        const s = startE2E(dir, GREEN, {}, 90_000)
        try {
          // within the cell's own time, so a pattern that never matches fails here, saying so
          await until(() => existsSync(want), 60_000, `${what} was called (its ssh line has: ${pattern})`)
          t.pause!()
          writeFileSync(paused, '')
          const t0 = Date.now()
          const r = await s.done
          const took = Date.now() - t0
          expect(r.output).toMatch(/target "box" could not start the run/)
          expect(r.code, r.output).toBe(0)
          expect(r.globalSetup).toBe(1)
          expect(took, r.output).toBeLessThan(45_000)
        } finally {
          t.unpause!()
          master.close()
        }
      })
    }

    /** Every folder under the paths (themselves included) a group or other user can enter, read or
     *  write, walked by node where the paths are; `node_modules` (the project's install) is not
     *  walked, a link is not followed. `seen` is every folder it walked. */
    const WALK = `const fs=require('fs'),p=require('path');const open=[],seen=[];const w=(d)=>{let s;try{s=fs.lstatSync(d)}catch{return}if(!s.isDirectory())return;seen.push(d);if(s.mode&0o077)open.push(d+' '+(s.mode&0o777).toString(8));for(const n of fs.readdirSync(d))if(n!=='node_modules')w(p.join(d,n))};for(const a of process.argv.slice(1))w(a);console.log(JSON.stringify({open,seen}))`
    const walkThere = (paths: string[]): { open: string[]; seen: string[] } => JSON.parse(t.sh(`node -e ${JSON.stringify(WALK).replace(/\$/g, '\\$')} ${paths.join(' ')}`))
    const walkHere = (paths: string[]): { open: string[]; seen: string[] } => JSON.parse(execFileSync(process.execPath, ['-e', WALK, ...paths], { encoding: 'utf8' }))

    it('round 5, 1: under umask 022, every folder dvitest made here and on the target is private while the run is away; CONTROL: the files arrive', async () => {
      const id = rid()
      const pids = `${t.scratch}/pids-modes-${id}`
      const go = `${t.scratch}/go-modes-${id}`
      const dir = fresh()
      mkdirSync(join(dir, 'tmp'))
      mkdirSync(join(dir, 'tests', 'deep', 'er'), { recursive: true })
      writeFileSync(join(dir, 'tests', 'deep', 'er', 'data.txt'), 'arrives\n')
      writeFileSync(
        join(dir, 'tests', 'modes.test.mjs'),
        `import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
it('waits until it is let go, and its data arrived', async () => {
  appendFileSync(${JSON.stringify(pids)}, process.pid + '\\n' + process.cwd() + '\\n')
  for (let i = 0; i < 1200 && !existsSync(${JSON.stringify(go)}); i++) await new Promise((r) => setTimeout(r, 100))
  expect(readFileSync('tests/deep/er/data.txt', 'utf8')).toBe('arrives\\n')
}, 150_000)
`,
      )
      const s = startE2E(dir, ['tests/modes.test.mjs'], { TMPDIR: join(dir, 'tmp') })
      try {
        await waitPid(pids, s.output)
        const cwd = t.sh(`sed -n 2p ${pids}`).trim()
        const top = t.sh(`cd ${JSON.stringify(cwd)} && pwd -P`).trim()
        // here: the cache folder (stage, store, known strings) and the temp folders
        const here = walkHere([join(dir, 'cache'), ...readdirSync(join(dir, 'tmp')).filter((n) => n.startsWith('dvitest-')).map((n) => join(dir, 'tmp', n))])
        // there: what dvitest made (the runs folder or the run's copy, and the history repositories);
        // rtest's mirrors of the staged folder too
        const target = t.target as { dir?: string; gitDir?: string }
        const paths =
          kind === 'rtest'
            ? ['/work/caches/dvitest', top, ...t.sh(`ls -d /work/sources/*/ 2>/dev/null || true`).trim().split('\n').filter(Boolean)]
            : kind === 'ssh-container'
              ? // the target's queue folder (~/.dvitest/queue) keeps the umask's mode by design (README)
                ['/home/runner/dv-runs', '/home/runner/.dvitest/git']
              : [String(target.dir), dirname(String(target.gitDir))]
        const there = walkThere(paths)
        t.sh(`touch ${go}`)
        const r = await s.done
        expect(r.code, r.output).toBe(0)
        wentAway(r)
        // the walks saw what a run makes: the staged tree and the store here; the run's tree, its
        // .git and the history repository there
        expect(here.seen.some((p) => /[\\/]stage[\\/].*[\\/]tests[\\/]deep[\\/]er$/.test(p)), here.seen.join('\n')).toBe(true)
        expect(here.seen.some((p) => /[\\/]history[\\/][^\\/]+\.git[\\/]objects$/.test(p)), here.seen.join('\n')).toBe(true)
        expect(there.seen.some((p) => p === `${top}/tests/deep/er`), there.seen.join('\n')).toBe(true)
        expect(there.seen.some((p) => p === `${top}/.git`), there.seen.join('\n')).toBe(true)
        expect(there.seen.some((p) => p.endsWith('.git/objects/pack') && !p.startsWith(top)), there.seen.join('\n')).toBe(true)
        expect(here.open).toEqual([])
        // what the run's own processes write in its TMPDIR (node's compile cache) keeps their umask;
        // the TMPDIR itself is private (round 21), so it is in no list here
        expect(there.open.filter((p) => !p.startsWith(`${dirname(top)}/tmp/`))).toEqual([])
        // round 6: no folder of the run is under the queue folder: the walks above saw none, and the
        // queue folders (here under the same parent as the cache and the temp folder; there the
        // target's own) hold no folder of a copy, a store or a result
        const content = /[\\/](stage|history|known|runs|dv-runs|git|tests|blob|\.git|\.dvitest-run|dvitest-[^\\/]*)$/
        const queueHere = join(dir, 'queue')
        expect(here.seen.filter((p) => p === queueHere || p.startsWith(`${queueHere}/`))).toEqual([])
        expect(walkHere([queueHere]).seen.filter((p) => content.test(p))).toEqual([])
        const queueThere = kind === 'rtest' ? null : kind === 'ssh-container' ? '/home/runner/.dvitest/queue' : (target as { env?: Record<string, string> }).env?.DVITEST_QUEUE_DIR ?? null
        if (queueThere !== null) {
          expect(there.seen.filter((p) => p === queueThere || p.startsWith(`${queueThere}/`))).toEqual([])
          expect(walkThere([queueThere]).seen.filter((p) => content.test(p))).toEqual([])
        }
      } finally {
        t.sh(`touch ${go}`)
        await s.done
      }
    })

    it("round 6, 1: the user's own ssh words that share a connection (`-S <path>` to a master with no keepalive, made first; `-o ControlPath=`, `ServerAliveInterval=0`): the config does not load, the word is named, and nothing reaches the target", async () => {
      const d = mkdtempSync('/tmp/dvt-uw-')
      const words = (t.target as { ssh: string[] }).ssh
      const host = String((t.target as { host: string }).host)
      const ctl = `${d}/ctl`
      // the master, made first, with no keepalive: what a user's `-S` would share
      execFileSync(words[0]!, [...words.slice(1), '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=0', '-M', '-S', ctl, '-N', '-f', host], { stdio: 'ignore' })
      try {
        for (const [user, named] of [
          [[...words, '-S', ctl], '-S'],
          [[...words, '-o', `ControlPath=${d}/%C`, '-o', 'ServerAliveInterval=0'], `ControlPath=${d}/%C`],
        ] as const) {
          const canary = `c6ssh${rid()}`
          const dir = fresh({ target: { ssh: user } })
          writeFileSync(join(dir, 'canary.txt'), `${canary}\n`)
          const r = await runE2E(dir, GREEN)
          expect(r.code, r.output).not.toBe(0)
          expect(r.output).toContain(`ssh word "${named}"`)
          expect(r.output).not.toContain('to target "box"')
          expect(found(canary)).toBe('')
        }
      } finally {
        try {
          execFileSync(words[0]!, [...words.slice(1), '-S', ctl, '-O', 'exit', host], { stdio: 'ignore' })
        } catch {
          /* gone */
        }
      }
    })

    const SLOW = (pids: string) => `import { appendFileSync } from 'node:fs'
import { it } from 'vitest'
it('waits', async () => {
  appendFileSync(${JSON.stringify(pids)}, process.pid + '\\n')
  await new Promise((r) => setTimeout(r, 90_000))
}, 120_000)
`
    const alive = (pid: string) => t.sh(`kill -0 ${pid} 2>/dev/null && echo yes || echo no`).trim() === 'yes'

    const SNAP = '// Vitest Snapshot v1, https://vitest.dev/guide/snapshot.html\n\nexports[`snap 1`] = `"old"`;\n'
    const snapFixture = (rtestignore: boolean) => {
      const dir = fresh()
      writeFileSync(join(dir, 'tests', 's.test.mjs'), `import { it, expect } from 'vitest'\nit('snap', () => { expect('new').toMatchSnapshot() })\n`)
      mkdirSync(join(dir, 'tests', '__snapshots__'))
      writeFileSync(join(dir, 'tests', '__snapshots__', 's.test.mjs.snap'), SNAP)
      if (rtestignore) writeFileSync(join(dir, '.rtestignore'), '__snapshots__/\n')
      commitAll(dir, 'a snapshot')
      return dir
    }

    it('round 11 (round 21: rtest is given the folder that holds the tree, whose top has no .rtestignore): a tracked .rtestignore that names the snapshots: the run goes, RED there as here', async () => {
      const dir = snapFixture(true)
      const here = await runE2E(dir, ['s.test'], { DVITEST_LOCAL: '1' })
      const away = await runE2E(dir, ['s.test'])
      expect(here.code, here.output).toBe(1)
      expect(away.output).toContain('to target "box"')
      expect(away.code, away.output).toBe(1)
      wentAway(away)
    }, 600_000)

    it('round 11 CONTROL: no .rtestignore: the run goes, RED there as here', async () => {
      const away = await runE2E(snapFixture(false), ['s.test'])
      wentAway(away)
      expect(away.code, away.output).toBe(1)
    }, 600_000)

    /** A first run fills the mirror; then the test is written again, RED (`change`) or the same, at
     *  the same size, and its time put back. */
    const sameSize = async (change: boolean) => {
      const dir = fresh()
      const f = join(dir, 'tests', 'q.test.mjs')
      writeFileSync(f, `import { it, expect } from 'vitest'\nit('q', () => { expect(1).toBe(1) })\n`)
      commitAll(dir, 'green')
      const first = await runE2E(dir, ['q.test'])
      const m = statSync(f).mtime
      writeFileSync(f, `import { it, expect } from 'vitest'\nit('q', () => { expect(1).toBe(${change ? 2 : 1}) })\n`)
      utimesSync(f, m, m)
      const here = await runE2E(dir, ['q.test'], { DVITEST_LOCAL: '1' })
      const away = await runE2E(dir, ['q.test'])
      return { first, here, away }
    }

    it('round 11: a test changed to red with the same size and its time put back, after a first run filled the mirror: RED, never green', async () => {
      const r = await sameSize(true)
      expect(r.first.code, r.first.output).toBe(0)
      wentAway(r.first)
      expect(r.here.code, r.here.output).toBe(1)
      expect(r.away.output).toContain('to target "box"')
      expect(r.away.code, r.away.output).toBe(1)
      // the staged file's time comes from its content: rtest's sync updates the mirror, and the run goes
      expect(r.away.output).toMatch(/dvitest: started \S+/)
      expect(r.away.output).not.toMatch(/this run stays here/)
    }, 900_000)

    it('round 11 CONTROL: the same steps, the file written again UNCHANGED: the run goes, GREEN there as here', async () => {
      const r = await sameSize(false)
      expect(r.first.code, r.first.output).toBe(0)
      expect(r.here.code, r.here.output).toBe(0)
      // the first run went too: the second remote row of the fixture's journal
      wentAway(r.away, 'box', 2)
      expect(r.away.code, r.away.output).toBe(0)
    }, 900_000)

    it('round 12: a WARM SLOT: two runs one after the other, the first one\'s install writes ignored outputs (a build folder, a generated module a test imports): BOTH go, green', async () => {
      // the install makes them in the target's copy of the tree; the second run must not find them
      // there (the tree check would call them "not sent" and the run would never go again)
      const dir = fresh({ opts: { install: `${INSTALL} && mkdir -p ignored/build && echo built > ignored/build/out.txt && printf 'export const made = 1\\n' > ignored/gen.mjs` } })
      writeFileSync(join(dir, 'tests', 'w.test.mjs'), `import { it, expect } from 'vitest'\nimport { made } from '../ignored/gen.mjs'\nit('the install made it', () => { expect(made).toBe(1) })\n`)
      commitAll(dir, 'a test imports a generated module')
      const one = await runE2E(dir, ['w.test'])
      const two = await runE2E(dir, ['w.test'])
      for (const [i, r] of [one, two].entries()) {
        wentAway(r, 'box', i + 1)
        expect(r.output).toMatch(/dvitest: started \S+/)
        expect(r.output).not.toMatch(/not ready/)
        expect(r.code, r.output).toBe(0)
      }
    }, 900_000)

    it('cell 11: Ctrl-C leaves no process of the run and no run folder on the target', async () => {
      const pids = `${t.scratch}/pids-${Date.now()}`
      const dir = fresh()
      writeFileSync(join(dir, 'tests', 'slow.test.mjs'), SLOW(pids))
      const runs = kind === 'rtest' ? '/work/runs' : stores()
      // THIS run's folder: what was not there before it (an earlier cell's run may still be ending)
      const list = () => t.sh(`ls -A ${runs} 2>/dev/null || true`).trim().split('\n').filter(Boolean)
      const before = new Set(list())
      const s = startE2E(dir, ['tests/slow.test.mjs'])
      const until = Date.now() + 180_000
      let pid = ''
      while (pid === '' && Date.now() < until) {
        pid = t.sh(`head -1 ${pids} 2>/dev/null || true`).trim()
        if (pid === '') await new Promise((r) => setTimeout(r, 500))
      }
      expect(pid, s.output()).not.toBe('')
      expect(alive(pid)).toBe(true)
      s.child.kill('SIGINT')
      const r = await s.done
      expect(r.code).not.toBe(0)
      const left = () => list().filter((f) => !before.has(f))
      const gone = Date.now() + 5_000
      while ((alive(pid) || left().length > 0) && Date.now() < gone) await new Promise((res) => setTimeout(res, 200))
      expect(alive(pid)).toBe(false)
      expect(left()).toEqual([])
    })

    it('cell 4: the connection killed after the run started is RED and names the target', async () => {
      const pids = `${t.scratch}/pids-kill-${Date.now()}`
      const dir = fresh()
      writeFileSync(join(dir, 'tests', 'slow.test.mjs'), SLOW(pids))
      const s = startE2E(dir, ['tests/slow.test.mjs'])
      const until = Date.now() + 180_000
      while (t.sh(`head -1 ${pids} 2>/dev/null || true`).trim() === '' && Date.now() < until) await new Promise((r) => setTimeout(r, 500))
      expect(s.output()).toContain('dvitest: started')
      // the transport goes (killed here): the connection is lost after the run started
      execFileSync('pkill', ['-KILL', '-P', String(s.child.pid)])
      const r = await s.done
      expect(r.code).not.toBe(0)
      expect(r.output).toMatch(/dvitest: target "box": .*the run is RED/)
    })

    it('cell 10: a target that does not answer is parked within the bound, then asked again; CONTROL: a healthy one is not', async () => {
      // EACH STEP HAS A BUDGET OF ITS OWN, and a step that runs out names itself. The steps with no
      // bound of dvitest's (a target's start; the run's staging, scan and snapshot before the
      // probe; a cold first run there, with its install) get a budget; the bounded step (the probe
      // of a target that does not answer) is TIMED from the moment the probe reached the target's
      // ssh wrapper (it writes that time) against answerMs plus SLACK_MS.
      const ANSWER_MS = 2_000
      const SLACK_MS = 3_000
      const step = async <T>(name: string, ms: number, p: Promise<T>, late?: () => void): Promise<T> => {
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          return await Promise.race([
            p,
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                late?.()
                reject(new Error(`cell 10: the step "${name}" did not end in ${ms / 1000} s`))
              }, ms)
            }),
          ])
        } finally {
          clearTimeout(timer)
        }
      }
      const starting = startTarget(kind, 'sleepy')
      // the cell ends only once the second target is stopped, also one that starts after its step
      // ran out: no container is left behind
      onTestFinished(async () => (await starting.catch(() => null))?.stop(), 90_000)
      const sleepy = await step('start the second target', 180_000, starting)
      try {
        // while the target is paused, its PROBE hangs as a step ssh itself does not bound would (a
        // name lookup, a ProxyCommand): ssh's own connect timeout would end it at answerMs too, so
        // only this takes it out of play, and dvitest's own bound is the one measured
        const here = tempDir()
        const state = join(here, 'state')
        writeFileSync(state, 'answers')
        const wrapper = join(here, 'sleepyssh')
        const words = sleepy.target.ssh as string[]
        // the first probe that reaches it while paused writes the time (ms) it came
        const probed = join(here, 'probed')
        const stampIt = `[ -f '${probed}' ] || '${process.execPath}' -e 'require("fs").writeFileSync(process.argv[1], String(Date.now()))' '${probed}'`
        writeFileSync(wrapper, `#!/bin/sh\nif [ "$(cat '${state}')" = paused ]; then case "$*" in *' true') ${stampIt}; exec sleep 60 ;; esac; fi\nexec ${words[0]} "$@"\n`)
        chmodSync(wrapper, 0o755)
        const sleepyTarget = { ...sleepy.target, ssh: [wrapper, ...words.slice(1)] }
        const key = parkKey(sleepyTarget as unknown as Target)
        const dir = fresh({ opts: { health: { answerMs: ANSWER_MS, parkMs: 6_000 } }, more: [sleepyTarget] })
        const parked = (): Record<string, number> => {
          try {
            return JSON.parse(read(join(dir, 'cache', 'parked.json')))
          } catch {
            return {}
          }
        }
        sleepy.pause!()
        writeFileSync(state, 'paused')
        const PARKED = /target "sleepy" did not answer \(no answer in 2 s\) — parked for 6 s/
        const probedAt = (): number | null => {
          const at = Number(existsSync(probed) ? read(probed) : '')
          return at > 0 ? at : null
        }
        const t0 = Date.now()
        const first = startE2E(dir, GREEN, { DVITEST_TARGET: 'sleepy' })
        let parkedAt: number | null = null
        for (;;) {
          if (PARKED.test(first.output())) {
            parkedAt = Date.now()
            break
          }
          const at = probedAt()
          if (first.child.exitCode !== null || (at === null ? Date.now() - t0 > 120_000 : Date.now() - at > ANSWER_MS + SLACK_MS)) break
          await new Promise((r) => setTimeout(r, 100))
        }
        const at = probedAt()
        if (parkedAt === null) first.child.kill('SIGKILL')
        expect(at, `cell 10: the step "the run's staging, scan and snapshot, up to the probe" did not reach the target in 120 s: ${first.output()}`).not.toBeNull()
        expect(first.output(), `cell 10: the step "the probe of a target that does not answer" printed no parked line within ${(ANSWER_MS + SLACK_MS) / 1000} s of the probe reaching the target`).toMatch(PARKED)
        expect(parkedAt! - at!, first.output()).toBeLessThan(ANSWER_MS + SLACK_MS)
        const firstRun = await step('the first run, here once the target is parked', 60_000, first.done, () => first.child.kill('SIGKILL'))
        expect(firstRun.code, firstRun.output).toBe(0)
        expect(parked()[key]).toBeGreaterThan(Date.now())
        const t1 = Date.now()
        const second = await step('the second run, while the target is parked', 90_000, runE2E(dir, GREEN, { DVITEST_TARGET: 'sleepy' }))
        expect(second.output).toContain('target "sleepy" is parked')
        expect(Date.now() - t1, second.output).toBeLessThan(60_000)
        sleepy.unpause!()
        writeFileSync(state, 'answers')
        await until(() => !((parked()[key] ?? 0) > Date.now()), 10_000, 'cell 10: the step "the park ends" did not end in 10 s')
        const third = await step('the third run: a cold first run on the target that answers again (its install)', 240_000, runE2E(dir, GREEN, { DVITEST_TARGET: 'sleepy' }))
        expect(third.code, third.output).toBe(0)
        wentAway(third, 'sleepy')
        // CONTROL: the healthy target was never parked
        const ok = await step('the CONTROL run on the healthy target', 240_000, runE2E(dir, GREEN))
        expect(ok.output).toContain('target "box"')
        expect(parked()[keyOf()]).toBeUndefined()
      } finally {
        sleepy.unpause?.()
        sleepy.stop()
      }
    }, 900_000)
  })
})

// REVIEW ROUND 4, P2-2: a repository git trusts through `safe.directory` (owned by another user, as
// in a devcontainer, a CI container or a bind mount). In a Linux container, root runs the send
// check on a repository the `runner` user owns, with the send check's own built code. With the
// entry in root's global config, the run goes: a snapshot is made in the store, and a push of it
// from the store works. CONTROL: with no entry, git itself refuses the repository, and the reason
// the run stays here names the cause (dubious ownership).
describe.skipIf(!kinds.includes('ssh-container'))('remote e2e: a repository trusted through safe.directory (ssh-container)', () => {
  const script = (trust: boolean) =>
    [
      'set -e',
      'install -d -o runner -g runner /work/r',
      `runuser -u runner -- bash -c 'cd /work/r && git init -q && git symbolic-ref HEAD refs/heads/main && echo hello > a.txt && git add . && git -c user.email=t@example.com -c user.name=t commit -qm first && git update-ref refs/remotes/origin/main HEAD && echo changed > a.txt'`,
      ...(trust ? ['git config --global --add safe.directory /work/r'] : []),
      'git init -q --bare /work/t.git',
      'cd /work/r',
      `node --input-type=module -e '
        const g = await import("/dvitest/dist/src/remote/git.js")
        const info = g.gitInfo("/work/r")
        const out = { info: info !== null, refusal: typeof g.gitRefusal === "function" ? g.gitRefusal("/work/r") : null }
        if (info !== null) {
          const { prepareSend } = await import("/dvitest/dist/src/remote/sendcheck.js")
          const { ownGit } = await import("/dvitest/dist/src/remote/store.js")
          const { mkdtempSync } = await import("node:fs")
          try {
            const set = prepareSend(info.top, info.base.sha, mkdtempSync("/tmp/stage-"), mkdtempSync("/tmp/cache-"))
            out.findings = set.findings
            out.snapshot = set.snapshot
            if (set.snapshot !== null) {
              ownGit(set.store, ["push", "-q", "/work/t.git", set.snapshot + ":refs/heads/run"])
              out.pushed = true
            }
          } catch (e) {
            out.error = String(e.message).split("\\n").slice(0, 4).join(" | ")
          }
        }
        console.log(JSON.stringify(out))
      '`,
      'git --git-dir /work/t.git show run:a.txt 2>/dev/null || true',
    ].join('\n')
  const inContainer = (trust: boolean): { out: Record<string, unknown>; target: string } => {
    const stdout = execFileSync(
      'docker',
      ['run', '--rm', '--entrypoint', 'bash', '-v', `${join(REPO, 'dist')}:/dvitest/dist:ro`, '-v', `${join(REPO, 'package.json')}:/dvitest/package.json:ro`, targetImage(), '-c', script(trust)],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 },
    )
    const lines = stdout.trim().split('\n')
    const at = lines.findIndex((l) => l.startsWith('{'))
    return { out: JSON.parse(lines[at]!), target: lines.slice(at + 1).join('\n') }
  }

  it('with the entry in the global config: the run goes, a snapshot is made, the push works', () => {
    const { out, target } = inContainer(true)
    expect(out.error, JSON.stringify(out)).toBeUndefined()
    expect(out.info).toBe(true)
    expect(out.findings).toEqual([])
    expect(out.snapshot).toMatch(/^[0-9a-f]{40}$/)
    expect(out.pushed).toBe(true)
    expect(target).toBe('changed')
  }, 300_000)

  it('CONTROL: with no entry, git refuses the repository, and the reason names it (dubious ownership)', () => {
    const { out } = inContainer(false)
    expect(out.info).toBe(false)
    expect(out.refusal).toMatch(/dubious ownership/)
  }, 300_000)
})
