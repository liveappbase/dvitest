// Pins remote runs on REAL targets (test/support/targets.ts): the rtest transport against rtest's
// own server scripts in a container, the ssh transport against the same kind of container, and
// the ssh transport against an sshd on this machine (the darwin target on a Mac). DVITEST_E2E
// names the kinds to run; the CI legs set it, so a kind there is never skipped.
// For each kind:
// - cells 2 and 14: the remote result equals the local one (JSON report, exit code); a mutant in
//   the fixture's test is RED on the target, and GREEN reverted.
// - cell 3: no local globalSetup and no local slot; the target ran the globalSetup and holds the
//   slot in its own queue; one local row, `remote: "box"`.
// - cell 6, SEND: an untracked file, a modified tracked file and a link inside arrive; an ignored
//   `.env` and an ignored folder do not; a link to a file outside the tree arrives as a link only.
//   No canary of what must not arrive is in the run folder or the transport's mirror. CONTROL: the
//   canary of the untracked file IS found (the search works).
// - cells 7 and P2-1: an untracked `.env`, or notes holding a token, keep the run here, and their
//   canary is not on the target; CONTROL: the same `.env` ignored lets the run go, still without it.
// - cell 8, HISTORY: a test that reads git history passes there; CONTROL: with no history, it fails.
// - cell 9, ENV: a listed plain name arrives, an unlisted one does not.
// - cell 4: the connection killed after `started` is RED and names the target.
// - cell 5: a target without a required tool is not ready: the run runs here and says why;
//   CONTROL: a tool it has lets the run go.
// - cell 10, HEALTH: a target that does not answer is parked (the park file says until when); a run
//   in that time does not wait for it; after it, it is asked again. CONTROL: a healthy target is
//   not parked.
// - cell 11, CTRL-C: SIGINT leaves no process of the run on the target within 5 s, and no run
//   folder; CONTROL: the process was alive before.
// - cell 12: the run on the target does not route again.
// - REVIEW ROUND 1, what EXISTS on the target (its run folder, rtest's mirror, and a probe test that
//   runs there): an untracked nested repository, a submodule, a staged never-committed `.env` and a
//   modified tracked `.npmrc` with an `_authToken` each keep the run here (one line names it; the
//   probe never ran there; no canary in the mirror). CONTROL, one run that goes: a staged plain file,
//   a modified plain file and a tracked file an ignore pattern matches arrive with their content; a nested repository inside an ignored
//   folder, an ignored file, an ignored file with a backslash in its name, and the content behind a
//   tracked link to a file outside the tree do not; the link arrives as a link.
// - KEEPALIVE: a target that freezes after `started` (the container paused) ends the run RED within
//   the bound health.answerMs gives, naming the target, which is then parked. CONTROL: a quiet test
//   longer than that bound on a target that answers is GREEN. Every ssh the transport starts
//   (rtest's own included) carries the keepalive options: a logging ssh shows them.
// - A target script killed by SIGKILL prints no variable value here, and no run prints one.
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { cleanupFixtures, tempDir } from './support/fixture.js'
import { freshE2E, runE2E, startE2E, writeE2EConfig, type E2ERun, type E2ESpec } from './support/e2e.js'
import { git } from './support/remote.js'
import { startTarget, wanted, type E2ETarget, type Kind } from './support/targets.js'

afterAll(cleanupFixtures)

const kinds = wanted()
const GREEN = ['tests/b.test.mjs', 'tests/c.test.mjs']
const read = (f: string) => readFileSync(f, 'utf8')
/** The run went to the target and its result was merged here: the line, no globalSetup here,
 *  and the one remote row. (A run that moved back here also prints the sending line.) */
const wentAway = (r: E2ERun, to = 'box') => {
  expect(r.output).toContain(`to target "${to}"`)
  expect(r.globalSetup, r.output).toBe(0)
  expect(r.admits.filter((a) => a.remote === to), r.output).toHaveLength(1)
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
    /** The transport's own copy of trees (rtest's mirror) and the run folders, on the target. */
    const stores = () => (kind === 'rtest' ? '/work/sources /work/runs' : kind === 'ssh-container' ? '/home/runner/.dvitest/runs' : String((t.target as { dir: string }).dir))
    const found = (canary: string) => t.sh(`grep -rl --exclude-dir=node_modules -- ${canary} ${stores()} 2>/dev/null || true`).trim()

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
      const C = { untracked: `c4u${id}`, modified: `c4m${id}`, env: `c4e${id}`, ignoredDir: `c4i${id}`, outside: `c4o${id}` }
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
      const outside = tempDir()
      writeFileSync(join(outside, 'far.txt'), `${C.outside}\n`)
      symlinkSync('notes/untracked.txt', join(dir, 'link-in'))
      symlinkSync(join(outside, 'far.txt'), join(dir, 'link-out'))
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
  expect(lstatSync('link-out').isSymbolicLink()).toBe(true)
  // on another machine the link dangles; on this one (an sshd here) it points to the same file,
  // and the search below does not follow it
  if (${JSON.stringify(kind !== 'ssh-local')}) expect(existsSync('link-out')).toBe(false)
  expect(existsSync('.env')).toBe(false)
  expect(existsSync('ignored')).toBe(false)
  for (const c of [${un(C.env)}, ${un(C.ignoredDir)}, ${un(C.outside)}]) {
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
      for (const c of [C.env, C.ignoredDir, C.outside]) expect(found(c), c).toBe('')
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
  expect(git('log', '-1', '--format=%s', 'HEAD')).toBe('fixture')
  expect(git('rev-parse', 'origin/main')).toBe(git('rev-parse', 'HEAD'))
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

    it('round 1, CONTROL: what goes arrives; what is ignored, and the content behind a link, does not', async () => {
      const C = { staged: `e2sp${rid()}`, modified: `e2md${rid()}`, nested: `e2ni${rid()}`, log: `e2lg${rid()}`, bs: `e2bs${rid()}`, kept: `e2kp${rid()}` }
      const tok = GHTOK()
      const { dir, seen } = withSeen()
      writeFileSync(join(dir, 'config.ini'), 'name=x\n')
      const outside = tempDir()
      writeFileSync(join(outside, 'far.txt'), `${tok}\n`)
      symlinkSync(join(outside, 'far.txt'), join(dir, 'link-tok'))
      // a TRACKED file that an ignore pattern matches (added with -f): it is sent like any other
      writeFileSync(join(dir, 'kept.log'), `${C.kept}\n`)
      git(dir, 'add', '-f', 'kept.log')
      commitAll(dir, 'config, a link and a forced file')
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
  expect(lstatSync('link-tok').isSymbolicLink()).toBe(true)
  for (const c of [${un(`${C.nested}a`)}, ${un(`${C.nested}b`)}, ${un(C.log)}, ${un(C.bs)}, ${un(tok)}]) {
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
      for (const c of [`${C.nested}a`, `${C.nested}b`, C.log, C.bs, tok]) expect(found(c), c).toBe('')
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
        expect(parked.box).toBeGreaterThan(Date.now())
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
      }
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

    const SLOW = (pids: string) => `import { appendFileSync } from 'node:fs'
import { it } from 'vitest'
it('waits', async () => {
  appendFileSync(${JSON.stringify(pids)}, process.pid + '\\n')
  await new Promise((r) => setTimeout(r, 90_000))
}, 120_000)
`
    const alive = (pid: string) => t.sh(`kill -0 ${pid} 2>/dev/null && echo yes || echo no`).trim() === 'yes'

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

    it('cell 10: a target that does not answer is parked, then asked again; CONTROL: a healthy one is not', async () => {
      const sleepy = await startTarget(kind, 'sleepy')
      try {
        const dir = fresh({ opts: { health: { answerMs: 2_000, parkMs: 6_000 } }, more: [sleepy.target] })
        const parked = () => {
          try {
            return JSON.parse(read(join(dir, 'cache', 'parked.json')))
          } catch {
            return {}
          }
        }
        sleepy.pause!()
        const first = await runE2E(dir, GREEN, { DVITEST_TARGET: 'sleepy' })
        expect(first.code, first.output).toBe(0)
        expect(first.output).toMatch(/target "sleepy" did not answer .* parked for 6 s/)
        expect(parked().sleepy).toBeGreaterThan(Date.now())
        const t0 = Date.now()
        const second = await runE2E(dir, GREEN, { DVITEST_TARGET: 'sleepy' })
        expect(second.output).toContain('target "sleepy" is parked')
        expect(Date.now() - t0).toBeLessThan(60_000)
        sleepy.unpause!()
        await new Promise((r) => setTimeout(r, 6_500))
        const third = await runE2E(dir, GREEN, { DVITEST_TARGET: 'sleepy' })
        expect(third.code, third.output).toBe(0)
        wentAway(third, 'sleepy')
        // CONTROL: the healthy target was never parked
        const ok = await runE2E(dir, GREEN)
        expect(ok.output).toContain('target "box"')
        expect(parked().box).toBeUndefined()
      } finally {
        sleepy.unpause?.()
        sleepy.stop()
      }
    })
  })
})
