// Pins remote runs in real vitest runs of the basic fixture, sent to a FAKE target on this machine
// (test/support/local-transport.mjs: it copies what git would send, runs dvitest's target script in
// a run folder, counts its calls). What a real transport adds (rtest, ssh) is in remote-e2e.
// - cell 1: each local-only condition makes ZERO transport calls; CONTROL: the same run with
//   DVITEST_TARGET makes exactly one probe and one run.
// - cell 2, RETURN EQUAL: the remote run's JSON report, exit code and summary equal the local
//   run's; CONTROL: a remote run with `-t` differs from the full run.
// - cell 3 and REV 2 P2-3: no local globalSetup and no local slot: the local journal has ONE row,
//   `remote: "t1"`, with the file count, annotate's fields and the submit-to-result time, no slot
//   and no hold row; the target's queue has the admission and the hold. A refusing policy stops a
//   remote run before ANY transport call, and the policy sees the target.
// - REV 2 P2-2: a vitest that ignores the redirect: the row says `redirectFailed` and one line
//   says so; CONTROL: the normal path has neither.
// - cell 4: a missing, garbled or other-version report, exit code 1 with a green report, and a
//   transport killed after `started` are each RED and name the target; CONTROL: an intact green
//   and an intact red run give their real verdict.
// - cell 5: a target that is not ready moves the run to the next; with none left it runs here.
// - cells 7 and P2-1: an untracked .env, or notes with a token, keep the run here (zero transport
//   calls) and the line names the file and the rule; the canary is not on the target; CONTROL: the
//   same file ignored, or without the token, goes to the target.
// - cell 8, HISTORY: a test that reads git history passes on the target; CONTROL: with no history
//   pushed it fails.
// - cell 9, ENV: a listed credential-like name fails the config, naming it and never its value,
//   with zero transport calls; CONTROL: listed plain names reach the target, unlisted ones do not.
// - cell 11, CTRL-C: SIGINT during a target run leaves no process of the run within 5 s and no run
//   folder; CONTROL: the process was alive before.
// - cell 12, RECURSION: a run on the target does not route again, even with DVITEST_TARGET set.
//   Two guards hold it there (the target role, and the blob reporter a target runs with); each
//   alone is pinned in remote-unit, and this cell goes red only when both are gone.
// - cell 12b, AUTO: with every local slot held the run goes away; CONTROL: with one free it stays
//   here and the transport is never called.
// - cell 14: a mutant in the fixture's test is RED on the target; reverted, GREEN.
// - X1-X6 (step 4): the one remote row says how the run ended, in `dvitest`: X1 a whole green run is
//   `passed`, with `targetRunS` (the run's own time on the target, from its `started` line to its
//   `ended` line) above 0 and below `resultS`; X2 the fixture's failing test is `failed`; X3 a
//   garbled report is `error`, with `remoteFailed`; X4 exit code 1 with a green report is `failed`;
//   X5 a run vitest also ran here (`redirectFailed`) carries this machine's result. X1 and X2 are
//   each other's control, X1 is X4's. X6 the attempt in flight names the run's tree (the folder
//   name). X7 the coverage provider's merge hook throws after the merge's end: exit 1 and ONE remote
//   row, "failed"; CONTROL: the same provider, its merge fine: exit 0, "passed".
// - HX the route keeps its check of the target next to the park file (health.json): a probe that
//   fails records `ok: false` with a fixed reason; a later run whose probe answers records `ok: true`.
// - FF-X the remote row records each test file of the merge and vitest's state for it, named from
//   THIS machine's vitest root: X1 a green merge, all `passed`, no errorFiles; FF-X2 one failing
//   file, with a vitest root below the git top and the target's top elsewhere: `tests/a.test.mjs`;
//   FF-X3 a serial `--bail=1` on the target, replayed by the merge: the failing file `failed`, the
//   never-started ones `queued`, and the merge's result `failed` (the merge gives `failed` where a
//   local bail gives `interrupted`: pinned); X4 exit code 1 with a green report: `failed`, every
//   file `passed`; X7 a coverage merge that throws after the end: `failed`, the files kept (CONTROL
//   `passed`, the same files); X3 an `error` row: neither key; FF-X5 redirectFailed, the target and
//   this machine given different outcomes: this machine's files. FF-X6 an unhandled rejection on
//   the target in a file whose assertions pass: `errorFiles` names it from this machine's vitest
//   root (the target's git top elsewhere).
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { cleanupFixtures, freshFixture, tempDir } from './support/fixture.js'
import { holder, killChildren, waitFor } from './support/queue.js'
import { freshRemote, git, GITIGNORE, runRemote, startRemote, transportCalls, writeRemoteConfig } from './support/remote.js'

afterEach(killChildren)
afterAll(cleanupFixtures)

const GREEN = ['tests/b.test.mjs', 'tests/c.test.mjs']
const lastLine = (out: string, re: RegExp) => stripVTControlCharacters(out).split('\n').filter((l) => re.test(l)).pop()?.trim()
const summary = (out: string) => [lastLine(out, /^\s*Test Files /), lastLine(out, /^\s*Tests /)]
const read = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8') : '')
const jsonl = (f: string) => read(f).split('\n').filter(Boolean).map((l) => JSON.parse(l))

describe('cell 1: local-only runs make no transport call', () => {
  const cases: [string, string[], Record<string, string>][] = [
    ['a snapshot update (-u)', ['-u'], {}],
    ['DVITEST_LOCAL=1', [], { DVITEST_LOCAL: '1' }],
    ['no DVITEST_TARGET (manual route)', [], { DVITEST_TARGET: '' }],
    ['the target role', [], { DVITEST_ROLE: 'target' }],
    ['a nested run (DVITEST_CHILD=1)', [], { DVITEST_CHILD: '1' }],
    ['a blob reporter here', ['--reporter=blob', '--outputFile.blob=out.blob.json'], {}],
  ]
  for (const [what, args, env] of cases) {
    it(what, async () => {
      const dir = freshRemote()
      const r = await runRemote(dir, { args: [...args, ...GREEN], env })
      expect(r.code, r.output).toBe(0)
      expect(r.calls).toEqual([])
    })
  }

  it('CONTROL: the same run with DVITEST_TARGET makes exactly one probe and one run', async () => {
    const dir = freshRemote()
    const r = await runRemote(dir, { args: GREEN })
    expect(r.code, r.output).toBe(0)
    expect(r.calls).toEqual(['probe t1', 'run t1'])
    expect(r.globalSetup, 'the run went away: no globalSetup here').toBe(0)
  })
})

describe('cell 2: the remote result equals the local one', () => {
  it('full run (red): same JSON report, same exit code, same summary', async () => {
    const dir = freshRemote()
    const here = await runRemote(dir, { env: { DVITEST_TARGET: '' } })
    const away = await runRemote(dir)
    expect(away.calls).toEqual(['probe t1', 'run t1'])
    expect(away.globalSetup).toBe(0)
    expect(here.globalSetup).toBe(1)
    expect(here.code).toBe(1)
    expect(away.code).toBe(here.code)
    expect(away.json).toEqual(here.json)
    expect(summary(away.output)).toEqual(summary(here.output))
    // the local reporters (the merge, after the target's own live output) print local paths,
    // never the target's run folder
    const merged = away.output.slice(away.output.lastIndexOf('blob report written to')).split('\n').slice(1).join('\n')
    expect(merged).toContain('Test Files')
    expect(merged).not.toContain('target-root')
  })

  it('the comparison sees a report that lost a file (a mutant of the result)', async () => {
    const dir = freshRemote()
    const here = await runRemote(dir, { env: { DVITEST_TARGET: '' } })
    const lost = await runRemote(dir, { env: { DVT_FAKE_T1: 'drop-file' } })
    expect(lost.calls).toEqual(['probe t1', 'run t1'])
    expect(lost.json).not.toEqual(here.json)
    // round 7: the run is RED, and the line names the target and the file
    expect(lost.output).toMatch(/target "t1": the target ran other test files than here \(here only: tests\/[abc]\.test\.mjs\).*the run is RED/)
  })

  it('CONTROL: a remote run with -t differs from the full run', async () => {
    const dir = freshRemote()
    const full = await runRemote(dir)
    const some = await runRemote(dir, { args: ['-t', 'passes'] })
    expect(some.json).not.toEqual(full.json)
  })
})

describe('cell 3 and P2-3: no local globalSetup, no local slot, one local row', () => {
  it('the local journal has one remote row; the target holds the slot and ran the globalSetup', async () => {
    const dir = freshRemote({ seam: true })
    // the target's globalSetup marker: set on the target only
    const tgs = join(dir, 'target-out.globalsetup')
    writeRemoteTargetEnv(dir, { DVT_GS: tgs })
    const r = await runRemote(dir, { args: GREEN })
    expect(r.code, r.output).toBe(0)
    expect(r.globalSetup).toBe(0)
    expect(read(tgs).split('\n').filter(Boolean)).toHaveLength(1)
    expect(r.admits).toHaveLength(1)
    expect(r.admits[0]).toMatchObject({ remote: 't1', specs: 2, origin: 'fixture', bypassed: false })
    expect(r.admits[0].slot).toBeUndefined()
    expect(typeof r.admits[0].resultS).toBe('number')
    expect(r.admits[0].redirectFailed).toBeUndefined()
    expect(r.holds).toEqual([])
    const tq = join(dir, 'target-queue')
    expect(jsonl(join(tq, 'admits.jsonl'))).toMatchObject([{ slot: 'normal', specs: 2 }])
    expect(jsonl(join(tq, 'holds.jsonl'))).toHaveLength(1)
    expect(r.poolCalls).toBe(0)
  })

  it('a refusing policy stops a remote run before any transport call; the policy saw the target', async () => {
    const dir = freshRemote({ seam: true })
    const log = join(dir, 'out.policy')
    const r = await runRemote(dir, { args: GREEN, env: { DVT_POLICY: 'refuse-remote', DVT_POLICY_LOG: log } })
    expect(r.code).not.toBe(0)
    expect(r.output).toContain('no run goes to t1')
    expect(r.calls).toEqual([])
    expect(read(log).split('\n').filter(Boolean)).toEqual(['call 2 t1'])
    expect(r.admits).toMatchObject([{ refused: true }])
  })

  it('CONTROL: an admitting policy lets the same run go', async () => {
    const dir = freshRemote({ seam: true })
    const r = await runRemote(dir, { args: GREEN, env: { DVT_POLICY_LOG: join(dir, 'out.policy') } })
    expect(r.code, r.output).toBe(0)
    expect(r.calls).toEqual(['probe t1', 'run t1'])
    expect(r.globalSetup, 'the run went away: no globalSetup here').toBe(0)
  })
})

/** Rewrite the fixture's target env (committed config) with these extra values. */
function writeRemoteTargetEnv(dir: string, env: Record<string, string>): void {
  const f = join(dir, 'vitest.config.mjs')
  const text = readFileSync(f, 'utf8').replace('"env":{', `"env":{${Object.entries(env).map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)},`).join('')}`)
  writeFileSync(f, text)
}

describe('P2-2: the redirect is checked', () => {
  it('a vitest that ignored the redirect: the row says redirectFailed and one line says so', async () => {
    const dir = freshRemote({ unredirect: true })
    const r = await runRemote(dir, { args: GREEN })
    expect(r.globalSetup).toBe(1)
    expect(r.output.match(/dvitest: the remote result was not used/g)).toHaveLength(1)
    expect(r.admits.find((a) => a.remote === 't1')).toMatchObject({ redirectFailed: true })
  })
})

describe('cell 4: a result that is not whole is RED and names the target', () => {
  for (const part of ['no-blob', 'garble', 'version', 'rc1-green', 'die-after']) {
    it(part, async () => {
      const dir = freshRemote()
      const r = await runRemote(dir, { args: GREEN, env: { DVT_FAKE_T1: part } })
      expect(r.code).not.toBe(0)
      expect(r.output).toMatch(/dvitest: .*target "t1"/)
      expect(r.calls).toEqual(['probe t1', 'run t1'])
    expect(r.globalSetup, 'the run went away: no globalSetup here').toBe(0)
    })
  }

  it('CONTROL: an intact green run is green and an intact red run is red', async () => {
    const dir = freshRemote()
    expect((await runRemote(dir, { args: GREEN })).code).toBe(0)
    expect((await runRemote(dir, { args: ['tests/a.test.mjs'] })).code).toBe(1)
  })
})

describe('cell 5: a target that is not ready', () => {
  it('moves the run to the next target, with one line why', async () => {
    const dir = freshRemote({ targets: 2, opts: { route: 'auto', queue: { budget: 1 } } })
    const hold = await holder('dvitest', join(dir, 'queue'), { budget: 1 })
    const fast = await holder('dvitest', join(dir, 'queue'), { budget: 1, fast: true })
    expect(hold.answer.held && fast.answer.held).toBe(true)
    const r = await runRemote(dir, { args: GREEN, env: { DVITEST_TARGET: '', DVT_FAKE_T1: 'not-ready' } })
    expect(r.code, r.output).toBe(0)
    expect(r.calls).toEqual(['probe t1', 'run t1', 'probe t2', 'run t2'])
    expect(r.output.match(/target "t1" could not start the run/g)).toHaveLength(1)
    expect(r.admits.find((a) => a.remote)).toMatchObject({ remote: 't2' })
  })

  it('with no target left, the run runs here', async () => {
    const dir = freshRemote()
    const r = await runRemote(dir, { args: GREEN, env: { DVT_FAKE_T1: 'not-ready' } })
    expect(r.code, r.output).toBe(0)
    expect(r.globalSetup).toBe(1)
    expect(r.admits.find((a) => a.slot === 'normal')).toBeDefined()
  })
})

const FAKE_TOKEN = ['gh', 'p_', 'Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1Qq0Pp9Oo8'].join('')

describe('cells 7 and P2-1: the send check keeps a run here', () => {
  it('an untracked .env: the run is local, the line names the file and the rule, the canary is not on the target', async () => {
    const dir = freshRemote()
    writeFileSync(join(dir, '.env'), 'CANARY=c4-canary-env\n')
    const r = await runRemote(dir, { args: GREEN, env: { DVT_FAKE_KEEP: '1' } })
    expect(r.code, r.output).toBe(0)
    expect(r.calls).toEqual([])
    expect(r.output).toMatch(/dvitest: .*\.env.*name/)
    expect(r.output).not.toContain('c4-canary-env')
    expect(existsSync(join(dir, 'target-root'))).toBe(false)
  })

  it('CONTROL: the same file ignored: the run goes, and the file is not on the target', async () => {
    const dir = freshRemote()
    writeFileSync(join(dir, '.gitignore'), `${read(join(dir, '.gitignore'))}.env\n`)
    writeFileSync(join(dir, '.env'), 'CANARY=c4-canary-env\n')
    const r = await runRemote(dir, { args: GREEN, env: { DVT_FAKE_KEEP: '1' } })
    expect(r.code, r.output).toBe(0)
    expect(r.calls).toEqual(['probe t1', 'run t1'])
    expect(r.globalSetup, 'the run went away: no globalSetup here').toBe(0)
    const runs = readdirSync(join(dir, 'target-root'))
    expect(runs).toHaveLength(1)
    // the tree is in the run folder under the top's own name
    expect(existsSync(join(dir, 'target-root', runs[0]!, basename(dir), 'package.json'))).toBe(true)
    expect(existsSync(join(dir, 'target-root', runs[0]!, basename(dir), '.env'))).toBe(false)
  })

  it('untracked notes with a token: the run is local and the token is never printed', async () => {
    const dir = freshRemote()
    writeFileSync(join(dir, 'notes.md'), `token ${FAKE_TOKEN}\n`)
    const r = await runRemote(dir, { args: GREEN })
    expect(r.code, r.output).toBe(0)
    expect(r.calls).toEqual([])
    expect(r.output).toMatch(/dvitest: .*notes\.md.*content: GitHub token/)
    expect(r.output).not.toContain(FAKE_TOKEN)
  })

  it('CONTROL: the same notes without the token go to the target', async () => {
    const dir = freshRemote()
    writeFileSync(join(dir, 'notes.md'), 'token: none\n')
    const r = await runRemote(dir, { args: GREEN })
    expect(r.calls).toEqual(['probe t1', 'run t1'])
    expect(r.globalSetup, 'the run went away: no globalSetup here').toBe(0)
  })
})

const HISTORY_TEST = `import { execFileSync } from 'node:child_process'
import { expect, it } from 'vitest'
const git = (...a) => execFileSync('git', a, { encoding: 'utf8' }).trim()
it('reads the history', () => {
  // HEAD is the snapshot of what was sent, on top of the remote branch, by dvitest's own identity
  expect(git('log', '-1', '--format=%s', 'origin/main')).toBe('fixture')
  expect(git('rev-parse', 'HEAD^')).toBe(git('rev-parse', 'origin/main'))
  expect(git('rev-parse', '--abbrev-ref', 'HEAD')).toBe('main')
  expect(git('log', '-1', '--format=%cn <%ce>', 'HEAD')).toBe('dvitest <dvitest@localhost>')
  // the untracked test file is in the snapshot: the tree is clean
  expect(git('status', '--porcelain', '--', 'tests/history.test.mjs')).toBe('')
})
`

describe('cell 8: history', () => {
  it('a test that reads git history passes on the target', async () => {
    const dir = freshRemote()
    writeFileSync(join(dir, 'tests', 'history.test.mjs'), HISTORY_TEST)
    const r = await runRemote(dir, { args: ['tests/history.test.mjs'] })
    expect(r.code, r.output).toBe(0)
    expect(r.calls).toEqual(['probe t1', 'run t1'])
    expect(r.globalSetup, 'the run went away: no globalSetup here').toBe(0)
  })

  it('CONTROL: with no history pushed it fails', async () => {
    const dir = freshRemote({ target: { history: false } })
    writeFileSync(join(dir, 'tests', 'history.test.mjs'), HISTORY_TEST)
    const r = await runRemote(dir, { args: ['tests/history.test.mjs'] })
    expect(r.code).toBe(1)
    expect(r.calls).toEqual(['probe t1', 'run t1'])
    expect(r.globalSetup, 'the run went away: no globalSetup here').toBe(0)
  })
})

const ENV_TEST = `import { expect, it } from 'vitest'
it('sees the listed names only', () => {
  expect(process.env.C4_PLAIN).toBe('plain-value')
  expect(process.env.C4_UNLISTED).toBeUndefined()
})
`

describe('cell 9: the env allowlist', () => {
  it('a listed credential-like name fails the config, naming it and never its value; no transport call', async () => {
    const dir = freshRemote({ opts: { env: ['C4_PLAIN', 'C4_TOKEN'] } })
    const r = await runRemote(dir, { args: GREEN, env: { C4_TOKEN: 'c4-token-value' } })
    expect(r.code).not.toBe(0)
    expect(r.output).toContain('C4_TOKEN')
    expect(r.output).not.toContain('c4-token-value')
    expect(r.calls).toEqual([])
  })

  it('CONTROL: a listed plain name reaches the target; an unlisted one does not', async () => {
    const dir = freshRemote({ opts: { env: ['C4_PLAIN'] } })
    writeFileSync(join(dir, 'tests', 'env.test.mjs'), ENV_TEST)
    const r = await runRemote(dir, { args: ['tests/env.test.mjs'], env: { C4_PLAIN: 'plain-value', C4_UNLISTED: 'u' } })
    expect(r.code, r.output).toBe(0)
    expect(r.calls).toEqual(['probe t1', 'run t1'])
    expect(r.globalSetup, 'the run went away: no globalSetup here').toBe(0)
  })
})

const SLOW_TEST = `import { appendFileSync } from 'node:fs'
import { it } from 'vitest'
it('waits', async () => {
  appendFileSync(process.env.DVT_PIDS, process.pid + '\\n')
  await new Promise((r) => setTimeout(r, 60_000))
}, 120_000)
`

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('cell 11: Ctrl-C', () => {
  it('SIGINT during a target run leaves no process of the run and no run folder', async () => {
    const dir = freshRemote()
    const pids = join(dir, 'target-pids')
    writeRemoteTargetEnv(dir, { DVT_PIDS: pids })
    writeFileSync(join(dir, 'tests', 'slow.test.mjs'), SLOW_TEST)
    const s = startRemote(dir, { args: ['tests/slow.test.mjs'], timeoutMs: 60_000 })
    await waitFor(() => read(pids).trim() !== '', 30_000, 'the slow test on the target')
    const pid = Number(read(pids).trim().split('\n')[0])
    // CONTROL: it was alive
    expect(alive(pid)).toBe(true)
    s.child.kill('SIGINT')
    const r = await s.done
    expect(r.code).not.toBe(0)
    await waitFor(() => !alive(pid), 5_000, 'the target process to end')
    expect(readdirSync(join(dir, 'target-root')).filter((f) => f.startsWith('run-'))).toEqual([])
  })
})

describe('cell 12: no recursion', () => {
  it('the run on the target does not route again, even with DVITEST_TARGET set there', async () => {
    const dir = freshRemote({ target: { env: { DVITEST_TARGET: 't1' } } })
    const r = await runRemote(dir, { args: GREEN })
    expect(r.code, r.output).toBe(0)
    expect(r.calls).toEqual(['probe t1', 'run t1'])
    expect(r.globalSetup, 'the run went away: no globalSetup here').toBe(0)
  })
})

describe('cell 12b: auto route', () => {
  it('every local slot held: the run goes to the target', async () => {
    const dir = freshRemote({ opts: { route: 'auto', queue: { budget: 1 } } })
    const hold = await holder('dvitest', join(dir, 'queue'), { budget: 1 })
    const fast = await holder('dvitest', join(dir, 'queue'), { budget: 1, fast: true })
    expect(hold.answer.held && fast.answer.held).toBe(true)
    const r = await runRemote(dir, { args: GREEN, env: { DVITEST_TARGET: '' } })
    expect(r.code, r.output).toBe(0)
    expect(r.calls).toEqual(['probe t1', 'run t1'])
    expect(r.globalSetup, 'the run went away: no globalSetup here').toBe(0)
  })

  it('CONTROL: a local slot free: the run stays here, no transport call', async () => {
    const dir = freshRemote({ opts: { route: 'auto', queue: { budget: 1 } } })
    const r = await runRemote(dir, { args: GREEN, env: { DVITEST_TARGET: '' } })
    expect(r.code, r.output).toBe(0)
    expect(r.calls).toEqual([])
  })
})

describe('cell 14: a mutant on the target', () => {
  it('a mutant in the test is red on the target; reverted, green', async () => {
    const dir = freshRemote()
    const f = join(dir, 'tests', 'b.test.mjs')
    const orig = read(f)
    writeFileSync(f, orig.replace('expect(true).toBe(true)', 'expect(true).toBe(false)'))
    const red = await runRemote(dir, { args: GREEN })
    expect(red.code).toBe(1)
    expect(red.calls).toEqual(['probe t1', 'run t1'])
    expect(red.globalSetup).toBe(0)
    writeFileSync(f, orig)
    expect(git(dir, 'status', '--porcelain', '--', 'tests')).toBe('')
    const green = await runRemote(dir, { args: GREEN })
    expect(green.code, green.output).toBe(0)
    expect(transportCalls(dir)).toEqual(['probe t1', 'run t1', 'probe t1', 'run t1'])
  })
})

/** On this machine only, coverage with a custom provider whose merge hook throws when DVT_COV_MERGE
 *  is `throw` (vitest calls it after the merge's run end, and exits 1 when it throws). */
const COVERAGE_MERGE = `{ name: 'coverage-merge', configureVitest({ vitest }) {
    if (process.env.DVITEST_ROLE === 'target') return
    vitest.config.coverage = { ...vitest.config.coverage, enabled: true, provider: 'custom', customProviderModule: vitest.config.root + '/out.cov-provider.mjs' }
  } },`
const COVERAGE_PROVIDER = `export default {
  getProvider() {
    let options
    return {
      name: 'merge-witness',
      initialize(ctx) { options = ctx.config.coverage },
      resolveOptions() { return options },
      clean() {},
      onAfterSuiteRun() {},
      generateCoverage() { return {} },
      reportCoverage() {},
      mergeReports() { if (process.env.DVT_COV_MERGE === 'throw') throw new Error('the coverage merge failed') },
    }
  },
}
`

describe('X1-X6: the remote row says how the run ended', () => {
  const row = (r: { admits: any[] }) => r.admits.find((a) => a.remote === 't1')

  it('X1: a whole green run: passed, with the run time on the target above 0 and below resultS', async () => {
    const r = await runRemote(freshRemote(), { args: GREEN })
    expect(r.code, r.output).toBe(0)
    const a = row(r)
    expect(a.dvitest.result).toBe('passed')
    expect(a.dvitest.targetRunS).toBeGreaterThan(0)
    expect(a.dvitest.targetRunS).toBeLessThan(a.resultS)
    expect(Object.keys(a.dvitest).sort()).toEqual(['files', 'result', 'targetRunS'])
    expect(a.dvitest.files).toEqual({ 'tests/b.test.mjs': 'passed', 'tests/c.test.mjs': 'passed' })
  })

  it('X2: the failing test of the fixture: failed', async () => {
    const r = await runRemote(freshRemote(), { args: ['tests/a.test.mjs'] })
    expect(r.code).toBe(1)
    expect(row(r).dvitest).toMatchObject({ result: 'failed', targetRunS: expect.any(Number) })
  })

  it('X3: a garbled report: error, with remoteFailed', async () => {
    const r = await runRemote(freshRemote(), { args: GREEN, env: { DVT_FAKE_T1: 'garble' } })
    expect(r.code).not.toBe(0)
    const a = row(r)
    expect(a.dvitest.result).toBe('error')
    expect(typeof a.remoteFailed).toBe('string')
    // an error row: no file facts
    for (const k of ['files', 'errorFiles', 'errorFilesMore']) expect(a.dvitest).not.toHaveProperty(k)
  })

  it('X7: the coverage merge hook throws after the merge ended: exit 1, one remote row "failed"; CONTROL merge fine: "passed"', async () => {
    for (const [mode, code, want] of [['throw', 1, 'failed'], ['ok', 0, 'passed']] as const) {
      const dir = freshRemote({ plugins: COVERAGE_MERGE })
      writeFileSync(join(dir, 'out.cov-provider.mjs'), COVERAGE_PROVIDER)
      const r = await runRemote(dir, { args: GREEN, env: { DVT_COV_MERGE: mode } })
      expect(r.code, r.output).toBe(code)
      if (mode === 'throw') expect(r.output).toContain('the coverage merge failed')
      const rows = r.admits.filter((a) => a.remote === 't1')
      expect(rows, mode).toHaveLength(1)
      expect(rows[0].dvitest.result, mode).toBe(want)
      // the files of the merge's end are kept whatever the merge did after it
      expect(rows[0].dvitest.files, mode).toEqual({ 'tests/b.test.mjs': 'passed', 'tests/c.test.mjs': 'passed' })
    }
  })

  it('HX: a failed check is kept in health.json next to the park file; a later good check clears it', async () => {
    const dir = freshRemote()
    const file = join(dir, 'target-cache', 'health.json')
    const entries = () => Object.values(JSON.parse(readFileSync(file, 'utf8')) as Record<string, { ok: boolean; reason?: string }>)
    const bad = await runRemote(dir, { args: GREEN, env: { DVT_FAKE_T1: 'refuse' } })
    expect(bad.calls).toEqual(['probe t1'])
    expect(entries()).toEqual([expect.objectContaining({ ok: false, reason: 'the check failed' })])
    writeFileSync(join(dir, 'target-cache', 'parked.json'), '{}\n')
    const good = await runRemote(dir, { args: GREEN })
    expect(good.code, good.output).toBe(0)
    expect(entries()).toEqual([expect.objectContaining({ ok: true })])
  })

  it('X4: exit code 1 with a green report: failed', async () => {
    const r = await runRemote(freshRemote(), { args: GREEN, env: { DVT_FAKE_T1: 'rc1-green' } })
    expect(r.code).not.toBe(0)
    const a = row(r)
    expect(a.remoteFailed).toBeUndefined()
    expect(a.dvitest.result).toBe('failed')
    expect(a.dvitest.files).toEqual({ 'tests/b.test.mjs': 'passed', 'tests/c.test.mjs': 'passed' })
  })

  it("X5: a run vitest also ran here (redirectFailed): this machine's result", async () => {
    const r = await runRemote(freshRemote({ unredirect: true }), { args: GREEN })
    expect(r.code, r.output).toBe(0)
    expect(row(r)).toMatchObject({ redirectFailed: true, dvitest: { result: 'passed' } })
  })

  it("X6: the attempt in flight names the run's tree, the folder name", async () => {
    const dir = freshRemote()
    const out = join(dir, 'out.inflight')
    const r = await runRemote(dir, { args: GREEN, env: { DVT_FAKE_INFLIGHT: JSON.stringify({ out, dirs: { here: join(dir, 'queue') } }) } })
    expect(r.code, r.output).toBe(0)
    const seen = read(out).split('\n').filter(Boolean).map((l) => JSON.parse(l))
    expect(seen).toEqual([{ here: { runs: [expect.objectContaining({ target: 't1', tree: basename(dir) })], unreadable: 0 } }])
  })

  it('FF-X2: one failing file is named from THIS machine\'s vitest root (below the git top; the target\'s top elsewhere)', async () => {
    // an outer repository with the project in a folder of it: the vitest root is not the git top
    const src = freshFixture()
    const outer = tempDir()
    const dir = join(outer, 'proj')
    cpSync(src, dir, { recursive: true })
    writeRemoteConfig(dir, {})
    writeFileSync(join(outer, '.gitignore'), GITIGNORE)
    git(outer, 'init', '-q')
    git(outer, 'config', 'maintenance.auto', 'false')
    git(outer, 'symbolic-ref', 'HEAD', 'refs/heads/main')
    git(outer, 'add', '-A')
    git(outer, 'commit', '-qm', 'outer')
    git(outer, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    const r = await runRemote(dir, { args: ['tests/a.test.mjs', 'tests/b.test.mjs'] })
    expect(r.calls).toEqual(['probe t1', 'run t1'])
    expect(r.globalSetup, 'the run went away').toBe(0)
    expect(r.code).toBe(1)
    expect(row(r).dvitest).toMatchObject({ result: 'failed', files: { 'tests/a.test.mjs': 'failed', 'tests/b.test.mjs': 'passed' } })
    expect(Object.keys(row(r).dvitest.files)).toEqual(['tests/a.test.mjs', 'tests/b.test.mjs'])
  })

  it("FF-X6: an unhandled rejection on the target in b, whose assertions pass: errorFiles names b from THIS machine's vitest root (the target's top elsewhere)", async () => {
    const src = freshFixture()
    const outer = tempDir()
    const dir = join(outer, 'proj')
    cpSync(src, dir, { recursive: true })
    writeRemoteConfig(dir, {})
    writeFileSync(join(dir, 'tests', 'b.test.mjs'), "import { expect, it } from 'vitest'\nit('leaves an unhandled rejection', async () => {\n  Promise.reject(new Error('unhandled on the target'))\n  await new Promise((r) => setTimeout(r, 20))\n  expect(1).toBe(1)\n})\n")
    writeFileSync(join(outer, '.gitignore'), GITIGNORE)
    git(outer, 'init', '-q')
    git(outer, 'config', 'maintenance.auto', 'false')
    git(outer, 'symbolic-ref', 'HEAD', 'refs/heads/main')
    git(outer, 'add', '-A')
    git(outer, 'commit', '-qm', 'outer')
    git(outer, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    const r = await runRemote(dir, { args: ['tests/b.test.mjs', 'tests/c.test.mjs'] })
    expect(r.calls).toEqual(['probe t1', 'run t1'])
    expect(r.globalSetup, 'the run went away').toBe(0)
    expect(r.code).toBe(1)
    expect(row(r).dvitest).toEqual({ result: 'failed', targetRunS: expect.any(Number), files: { 'tests/b.test.mjs': 'passed', 'tests/c.test.mjs': 'passed' }, errorFiles: ['tests/b.test.mjs'] })
  })

  it('FF-X3: a serial --bail=1 on the target, replayed by the merge: a failed, the never-started files queued, the merge result failed', async () => {
    const dir = freshRemote()
    // the failing file is the largest, so the sequencer runs it first
    writeFileSync(join(dir, 'tests', 'a.test.mjs'), `${read(join(dir, 'tests', 'a.test.mjs'))}${'// a larger file runs first\n'.repeat(200)}`)
    git(dir, 'add', '-A')
    git(dir, 'commit', '-qm', 'bigger a')
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    const r = await runRemote(dir, { args: ['--bail=1', '--no-file-parallelism'] })
    expect(r.calls).toEqual(['probe t1', 'run t1'])
    expect(r.code).toBe(1)
    expect(row(r).dvitest).toMatchObject({ result: 'failed', files: { 'tests/a.test.mjs': 'failed', 'tests/b.test.mjs': 'queued', 'tests/c.test.mjs': 'queued' } })
  })

  it("FF-X5: redirectFailed, b failing on the target and passing here: the row has this machine's files", async () => {
    const dir = freshRemote({ unredirect: true })
    writeRemoteTargetEnv(dir, { DVT_ON_TARGET: '1' })
    writeFileSync(join(dir, 'tests', 'b.test.mjs'), "import { expect, it } from 'vitest'\nit('passes here only', () => { expect(process.env.DVT_ON_TARGET).toBeUndefined() })\n")
    git(dir, 'add', '-A')
    git(dir, 'commit', '-qm', 'b differs on the target')
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    const r = await runRemote(dir, { args: GREEN })
    expect(r.globalSetup, 'vitest ran the run here as well').toBe(1)
    // the target's own row: the target's outcome differed
    expect(jsonl(join(dir, 'target-queue', 'holds.jsonl')).map((h) => h.dvitest)).toEqual([{ result: 'failed', files: { 'tests/b.test.mjs': 'failed', 'tests/c.test.mjs': 'passed' } }])
    expect(row(r)).toMatchObject({ redirectFailed: true, dvitest: { result: 'passed', files: { 'tests/b.test.mjs': 'passed', 'tests/c.test.mjs': 'passed' } } })
  })
})
