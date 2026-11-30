// Pins watch mode OUT OF THE QUEUE, in real vitest runs of the queue fixture. A watch run takes no
// slot: it runs unqueued, says so in one line, gets at most min(files, 2) workers on EVERY run
// (also after a config-file edit restarts vitest in the same process), and writes one
// admits.jsonl row per run with its file count and how long it ran (`watch: true,
// unqueued: true`), so a project can add up the machine time of its watch runs.
//
// No escape through "watch": a bare `vitest` whose stdin is not a TTY (how an agent or CI starts
// it) resolves to run mode, and IS queued. CONTROL: `vitest --watch` is not queued. A config file
// with `watch: true` in such a shell is a watch run: capped and journaled like any other.
//
// WATCH MODE MAKES NO POLICY CALL (round 6). A watch run is unqueued, capped and journaled, and
// never asks the policy: not at the first run, not at a rerun, not after a config restart, not with
// `--standalone`. Every watch row says `policy: "skipped"`. A counting fake shows 0 calls, and a
// refusing policy refuses nothing in watch mode. CONTROL: the same policy in RUN mode is asked
// exactly once, and its refusal still refuses (non-zero exit, no test module loaded, one refused
// row). The round-6 regression cell (a slow policy, a file save every 250 ms while it would have
// been answering) is a normal watch run: no refused row, no exit. A plugin after dvitest() that
// sets the include changes what a watcher with a policy runs exactly as it changes a watcher
// without one (round 5, P1).
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { readAdmits, readHolds } from '../src/queue/index.js'
import { cleanupFixtures, filesStarted, freshQueueFixture, maxConcurrent, REPO, runFixture, startFixture, type RunOptions, type StartedRun } from './support/fixture.js'
import { killChildren, probe, sleep, slotFile, waitFor } from './support/queue.js'

afterEach(killChildren)
afterAll(cleanupFixtures)

const watching: StartedRun[] = []
afterEach(async () => {
  for (const w of watching.splice(0)) {
    if (w.child.exitCode === null && w.child.signalCode === null) w.child.kill('SIGKILL')
    await w.done
  }
})

function start(dir: string, o: RunOptions): StartedRun {
  const w = startFixture(dir, { reporters: ['--reporter=default'], timeoutMs: 120_000, ...o })
  watching.push(w)
  return w
}

const opts = { queue: { budget: 1, pollMs: 50 } }
const NAMES = ['slot-0', 'fast-0'] as const

/** Samples the queue's slots until stopped: did this run ever hold one? */
function anySlot(q: string) {
  let seen = false
  let on = true
  const loop = (async () => {
    while (on) {
      if (NAMES.some((n) => probe(slotFile(q, n)) === 'held')) seen = true
      await sleep(10)
    }
  })()
  return { stop: async () => { on = false; await loop; return seen } }
}

function intervals(dir: string): [number, number, number][] {
  try {
    return readFileSync(join(dir, 'out.iv'), 'utf8').trim().split('\n').filter(Boolean).map((l) => l.split(' ').map(Number) as [number, number, number])
  } catch {
    return []
  }
}

const watchRows = (q: string) => readAdmits(q, 0).filter((r) => r.watch === true)

describe('no escape through "watch"', () => {
  it('a bare `vitest` with stdin not a TTY runs in run mode and IS queued', async () => {
    const dir = freshQueueFixture({ opts })
    const q = join(dir, 'queue')
    const run = start(dir, { bare: true, args: ['two/'], env: { DVT_SLEEP: '1500' } })
    await waitFor(() => filesStarted(dir) > 0, 30_000, 'the run to start its files')
    expect(probe(slotFile(q, 'slot-0')), 'during the run').toBe('held')
    const r = await run.done
    expect(r.code, r.output).toBe(0)
    expect(r.admits).toEqual([expect.objectContaining({ kind: 'vitest', slot: 'normal', specs: 2 })])
    expect(r.admits[0].watch).toBeUndefined()
    expect(r.holds).toHaveLength(1)
  }, 120_000)

  it('CONTROL: `vitest --watch` is not queued: no slot during its run, one watch row', async () => {
    const dir = freshQueueFixture({ opts })
    const q = join(dir, 'queue')
    const slots = anySlot(q)
    const w = start(dir, { bare: true, args: ['--watch', 'two/'], env: { DVT_SLEEP: '1500' } })
    await waitFor(() => intervals(dir).length === 2, 30_000, 'the watch run to end')
    await sleep(300)
    expect(await slots.stop(), 'a slot held during the watch run').toBe(false)
    await waitFor(() => watchRows(q).length === 1, 10_000, 'the watch run\'s row')
    expect(readAdmits(q, 0)).toEqual([expect.objectContaining({ kind: 'vitest', watch: true, unqueued: true, specs: 2 })])
    expect(readAdmits(q, 0)[0]!.slot).toBeUndefined()
    expect(readHolds(q, 0)).toEqual([])
    expect(w.output()).toContain('watch mode is not queued')
    expect(w.child.exitCode, 'the watcher is still running').toBeNull()
  }, 120_000)

  it('config `watch: true` in a shell with no TTY: capped at 2 workers and journaled like any watch run', async () => {
    const dir = freshQueueFixture({ opts, test: { watch: true, maxWorkers: 4 } })
    const q = join(dir, 'queue')
    const slots = anySlot(q)
    const w = start(dir, { bare: true, env: { DVT_SLEEP: '300' } })
    await waitFor(() => intervals(dir).length === 14, 60_000, 'the watch run to end')
    await sleep(300)
    expect(maxConcurrent(intervals(dir)), 'test files at once').toBeLessThanOrEqual(2)
    expect(await slots.stop(), 'a slot held during the watch run').toBe(false)
    await waitFor(() => watchRows(q).length === 1, 10_000, 'the watch run\'s row')
    expect(watchRows(q)[0]).toMatchObject({ unqueued: true, specs: 14 })
    expect(w.child.exitCode, 'the watcher is still running').toBeNull()
  }, 120_000)
})

describe('the cap on every watch run, also after a config restart; one row per run', () => {
  it('every run of 14 files runs at most 2 at once, before and after the restart, and each has its row', async () => {
    const dir = freshQueueFixture({ opts, test: { maxWorkers: 4 } })
    const q = join(dir, 'queue')
    const slots = anySlot(q)
    const w = start(dir, { watch: true, env: { DVT_SLEEP: '300' } })
    const runOf = async (what: string) => {
      const from = intervals(dir).length - (intervals(dir).length % 14)
      await waitFor(() => intervals(dir).length >= from + 14, 60_000, what)
      return intervals(dir).slice(from, from + 14)
    }
    const first = await runOf('the first run')
    expect(maxConcurrent(first), 'the first run').toBeLessThanOrEqual(2)
    await sleep(500)
    appendFileSync(join(dir, 'work.mjs'), '// edit\n')
    const rerun = await runOf('the rerun')
    expect(rerun).toHaveLength(14)
    expect(maxConcurrent(rerun), 'the rerun').toBeLessThanOrEqual(2)
    appendFileSync(join(dir, 'vitest.config.mjs'), '// edit\n')
    await waitFor(() => w.output().includes('Restarting due to config changes'), 30_000, 'the restart')
    // a restart may run the files again: wait until the restarted watcher is idle (whole runs
    // only, and no file ended for 1.5 s, twice)
    const until = Date.now() + 60_000
    for (let stable = 0; stable < 2; ) {
      if (Date.now() > until) throw new Error('timed out waiting for idle after the restart')
      const at = intervals(dir).length
      await sleep(1500)
      stable = at % 14 === 0 && intervals(dir).length === at ? stable + 1 : 0
    }
    const runs = intervals(dir).length / 14
    appendFileSync(join(dir, 'work.mjs'), '// edit\n')
    const after = await runOf('the rerun after the restart')
    expect(after).toHaveLength(14)
    expect(maxConcurrent(after), 'the rerun after the restart').toBeLessThanOrEqual(2)
    expect(await slots.stop(), 'a slot held by the watcher').toBe(false)
    // one row per run, each with its file count and how long it ran
    await waitFor(() => watchRows(q).length === runs + 1, 10_000, 'a row for each run')
    const all = watchRows(q)
    // a watch run makes no policy call, with or without a policy: every row says so
    for (const r of all) expect(r).toMatchObject({ kind: 'vitest', unqueued: true, specs: 14, policy: 'skipped' })
    // 14 files of 300 ms, 2 at once: each run took 2 s or more
    for (const r of all) expect(r.durationS as number).toBeGreaterThanOrEqual(2)
    expect(readHolds(q, 0)).toEqual([])
    expect(w.child.exitCode, 'the watcher is still running').toBeNull()
  }, 180_000)

  it('CONTROL: the same files in `vitest run` run more than 2 at once', async () => {
    const r = await runFixture(freshQueueFixture({ opts, test: { maxWorkers: 4 } }), { env: { DVT_SLEEP: '300' } })
    expect(r.code).toBe(0)
    expect(maxConcurrent(r.intervals)).toBeGreaterThan(2)
  }, 120_000)
})

const fileLines = (file: string) => {
  try {
    return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean)
  } catch {
    return []
  }
}
const policyCalls = (dir: string) => fileLines(join(dir, 'policy.log'))

describe('a watcher with a policy runs the files of the FINAL config, with no policy call (round 5, P1; round 6)', () => {
  const url = (f: string) => JSON.stringify(pathToFileURL(join(REPO, 'test', 'support', f)).href)
  const BOTH = ['many/**/*.test.mjs', 'two/**/*.test.mjs']
  const TWO = ['two/**/*.test.mjs']
  const ALL = [...Array.from({ length: 12 }, (_, i) => `many/f${String(i + 1).padStart(2, '0')}.test.mjs`), 'two/g1.test.mjs', 'two/g2.test.mjs']

  /** The queue fixture with a plugin AFTER dvitest() that sets the include in its own
   *  configureVitest: `narrow` (config: both folders, final: two/) or `widen` (the reverse). A
   *  reporter writes the name of every test file that ran to names.log. */
  function laterFixture(mode: 'narrow' | 'widen', policy: boolean): string {
    const dir = freshQueueFixture({ opts })
    const [config, final] = mode === 'narrow' ? [BOTH, TWO] : [TWO, BOTH]
    writeFileSync(join(dir, 'names.mjs'), [
      `import { appendFileSync } from 'node:fs'`,
      `import { relative } from 'node:path'`,
      `export default class Names { onTestModuleEnd(m) { appendFileSync(${JSON.stringify(join(dir, 'names.log'))}, relative(${JSON.stringify(dir)}, m.moduleId) + '\\n') } }`,
    ].join('\n'))
    writeFileSync(join(dir, 'vitest.config.mjs'), [
      `import { defineConfig } from 'vitest/config'`,
      `import { witnessPlugin } from ${url('witness.mjs')}`,
      `import { seam } from ${url('seam.mjs')}`,
      `const later = { name: 'later', configureVitest({ project }) { project.config.include = ${JSON.stringify(final)} } }`,
      `export default defineConfig({`,
      `  plugins: [witnessPlugin({ ...${JSON.stringify(opts)}${policy ? ', ...seam' : ''} }), later],`,
      `  test: { include: ${JSON.stringify(config)}, globalSetup: ['./global-setup.mjs'] },`,
      `})`,
    ].join('\n'))
    return dir
  }

  const reporters = (dir: string) => ['--reporter=default', `--reporter=${join(dir, 'names.mjs')}`]
  const env = (dir: string) => ({ DVT_POLICY_LOG: join(dir, 'policy.log') })
  const names = (dir: string) => fileLines(join(dir, 'names.log')).sort()

  /** The files the watcher's FIRST run ran. */
  async function firstWatchRun(policy: boolean, mode: 'narrow' | 'widen'): Promise<{ dir: string; files: string[] }> {
    const dir = laterFixture(mode, policy)
    const w = start(dir, { watch: true, reporters: reporters(dir), env: env(dir) })
    await waitFor(() => watchRows(join(dir, 'queue')).length === 1, 60_000, `the first watch run's row (${mode}, policy ${policy})`)
    expect(w.child.exitCode, 'the watcher is still running').toBeNull()
    return { dir, files: names(dir) }
  }

  async function runMode(mode: 'narrow' | 'widen'): Promise<string[]> {
    const dir = laterFixture(mode, true)
    const r = await runFixture(dir, { reporters: reporters(dir), env: env(dir) })
    expect(r.code, r.output).toBe(0)
    return names(dir)
  }

  it('narrowed by the later plugin: a watcher with a policy runs exactly the files of one without; a file the final config excludes does not run', async () => {
    const without = await firstWatchRun(false, 'narrow')
    expect(without.files, 'CONTROL: watch with no policy').toEqual(['two/g1.test.mjs', 'two/g2.test.mjs'])
    expect(await runMode('narrow'), 'CONTROL: run mode').toEqual(['two/g1.test.mjs', 'two/g2.test.mjs'])
    const withPolicy = await firstWatchRun(true, 'narrow')
    expect(withPolicy.files, 'watch with a policy').toEqual(without.files)
    expect(policyCalls(withPolicy.dir), 'no policy call in watch mode').toEqual([])
  }, 180_000)

  it('widened by the later plugin: a watcher with a policy runs every file the final config adds', async () => {
    const without = await firstWatchRun(false, 'widen')
    expect(without.files, 'CONTROL: watch with no policy').toEqual(ALL)
    expect(await runMode('widen'), 'CONTROL: run mode').toEqual(ALL)
    const withPolicy = await firstWatchRun(true, 'widen')
    expect(withPolicy.files, 'watch with a policy').toEqual(without.files)
    expect(policyCalls(withPolicy.dir), 'no policy call in watch mode').toEqual([])
  }, 180_000)
})

describe('watch mode makes no policy call (round 6)', () => {
  const refusedRows = (q: string) => readAdmits(q, 0).filter((r) => r.refused === true)
  /** The rows of watch runs that RAN (an old build wrote a refused watch row too). */
  const ranRows = (q: string) => watchRows(q).filter((r) => r.refused !== true)

  it('a refusing policy is never asked by a watcher: the first run, a rerun and a run after a config restart run, every row says policy: "skipped"', async () => {
    const dir = freshQueueFixture({ opts, seam: true })
    const q = join(dir, 'queue')
    const slots = anySlot(q)
    const w = start(dir, { watch: true, args: ['two/'], env: { DVT_POLICY: 'refuse-all', DVT_POLICY_LOG: join(dir, 'policy.log'), DVT_LOADED: join(dir, 'loaded.log'), DVT_SLEEP: '200' } })
    await waitFor(() => ranRows(q).length === 1 || w.child.exitCode !== null, 30_000, 'the first watch run\'s row')
    expect(w.child.exitCode, `the watcher is still running\n${w.output()}`).toBeNull()
    await sleep(500)
    appendFileSync(join(dir, 'two', 'g1.test.mjs'), '// edit\n')
    await waitFor(() => ranRows(q).length === 2 || w.child.exitCode !== null, 30_000, 'the rerun\'s row')
    appendFileSync(join(dir, 'vitest.config.mjs'), '// edit\n')
    await waitFor(() => w.output().includes('Restarting due to config changes') || w.child.exitCode !== null, 30_000, 'the restart')
    expect(w.child.exitCode, `the watcher is still running\n${w.output()}`).toBeNull()
    // a restart may run the files again: wait until the restarted watcher is idle (no new row and
    // no file started for 1.5 s, twice)
    const until = Date.now() + 60_000
    for (let stable = 0; stable < 2 && w.child.exitCode === null; ) {
      if (Date.now() > until) throw new Error('timed out waiting for idle after the restart')
      const at = [ranRows(q).length, filesStarted(dir)].join()
      await sleep(1500)
      stable = [ranRows(q).length, filesStarted(dir)].join() === at ? stable + 1 : 0
    }
    const n = ranRows(q).length
    await sleep(500)
    appendFileSync(join(dir, 'two', 'g1.test.mjs'), '// edit\n')
    await waitFor(() => ranRows(q).length > n || w.child.exitCode !== null, 30_000, 'a rerun\'s row after the restart')
    expect(w.child.exitCode, `the watcher is still running\n${w.output()}`).toBeNull()
    expect(policyCalls(dir), 'no policy call').toEqual([])
    expect(refusedRows(q), 'no refused row').toEqual([])
    for (const r of watchRows(q)) expect(r).toMatchObject({ unqueued: true, policy: 'skipped', origin: 'fixture' })
    expect(watchRows(q).map((r) => r.specs).slice(0, 2)).toEqual([2, 1])
    expect(w.output()).not.toContain('this run is refused')
    expect(fileLines(join(dir, 'loaded.log')).length, 'the test files ran').toBeGreaterThan(0)
    expect(await slots.stop(), 'a slot held by the watcher').toBe(false)
  }, 180_000)

  it('CONTROL: the same policy in RUN mode is asked exactly once, and its refusal refuses: non-zero exit, no test module loaded, one refused row', async () => {
    const dir = freshQueueFixture({ opts, seam: true })
    const q = join(dir, 'queue')
    const r = await runFixture(dir, { args: ['two/'], env: { DVT_POLICY: 'refuse-all', DVT_POLICY_LOG: join(dir, 'policy.log'), DVT_LOADED: join(dir, 'loaded.log') } })
    expect(r.code, r.output).not.toBe(0)
    expect(r.code).not.toBeNull()
    expect(r.output).toContain('this run is refused — every run goes to CI')
    expect(policyCalls(dir), 'one policy call').toEqual(['call 2'])
    expect(fileLines(join(dir, 'loaded.log')), 'no test module loaded').toEqual([])
    expect(refusedRows(q)).toEqual([expect.objectContaining({ refused: true, refusal: 'every run goes to CI', specs: 2 })])
    expect(readAdmits(q, 0)).toHaveLength(1)
    expect(readAdmits(q, 0)[0]!.policy).toBeUndefined()
  }, 120_000)

  it('REGRESSION (round 6): a slow refusing policy and a file save every 250 ms while it would be answering: a normal watch run, no refused row, no exit', async () => {
    const dir = freshQueueFixture({ opts, seam: true })
    const q = join(dir, 'queue')
    const w = start(dir, { watch: true, args: ['two/'], env: { DVT_POLICY: 'refuse-all', DVT_POLICY_DELAY_MS: '3000', DVT_POLICY_LOG: join(dir, 'policy.log'), DVT_SLEEP: '100' } })
    // saves from the start until well past the policy's delay (the old design's wait)
    for (const until = Date.now() + 5000; Date.now() < until && w.child.exitCode === null; ) {
      appendFileSync(join(dir, 'two', 'g1.test.mjs'), '// edit\n')
      await sleep(250)
    }
    // then the watcher settles: no file ran for 1.5 s, twice
    const until = Date.now() + 60_000
    for (let stable = 0; stable < 2 && w.child.exitCode === null; ) {
      if (Date.now() > until) throw new Error('timed out waiting for the watcher to settle')
      const at = filesStarted(dir)
      await sleep(1500)
      stable = filesStarted(dir) === at ? stable + 1 : 0
    }
    expect(w.child.exitCode, `the watcher is still running\n${w.output()}`).toBeNull()
    expect(refusedRows(q), 'no refused row').toEqual([])
    expect(w.output()).not.toContain('this run is refused')
    expect(policyCalls(dir), 'no policy call').toEqual([])
    expect(watchRows(q).length, 'the watch runs wrote their rows').toBeGreaterThanOrEqual(1)
    for (const r of watchRows(q)) expect(r).toMatchObject({ unqueued: true, policy: 'skipped' })
    expect(filesStarted(dir), 'the test files ran').toBeGreaterThan(0)
  }, 180_000)

  it('`--standalone` with a refusing policy: a file edit runs with no policy call, every row says `policy: "skipped"`, and no slot is held', async () => {
    const dir = freshQueueFixture({ opts, seam: true })
    const q = join(dir, 'queue')
    const slots = anySlot(q)
    const w = start(dir, { watch: true, args: ['--standalone'], env: { DVT_POLICY: 'refuse-all', DVT_POLICY_LOG: join(dir, 'policy.log'), DVT_SLEEP: '200' } })
    await waitFor(() => /Waiting for file changes/.test(w.output()) || w.child.exitCode !== null, 30_000, 'the standalone watcher to wait')
    expect(w.child.exitCode, w.output()).toBeNull()
    expect(filesStarted(dir), 'standalone runs no test at the start').toBe(0)
    // "Waiting for file changes" can come before the file watcher sees an edit (its first scan),
    // so edit again until a rerun starts: wait for the state, never for a time
    const until = Date.now() + 30_000
    while (filesStarted(dir) === 0 && w.child.exitCode === null) {
      if (Date.now() > until) throw new Error('timed out waiting for an edit to start a rerun')
      appendFileSync(join(dir, 'two', 'g1.test.mjs'), '// edit\n')
      for (const t = Date.now() + 2000; Date.now() < t && filesStarted(dir) === 0 && w.child.exitCode === null; ) await sleep(50)
    }
    await waitFor(() => watchRows(q).length >= 1 || w.child.exitCode !== null, 30_000, 'the rerun\'s row')
    expect(w.child.exitCode, `the watcher is still running\n${w.output()}`).toBeNull()
    // no run of the watcher asks the policy: every row says so
    for (const r of watchRows(q)) expect(r).toEqual(expect.objectContaining({ unqueued: true, specs: 1, policy: 'skipped' }))
    expect(readAdmits(q, 0).filter((r) => r.refused === true), 'no refused row').toEqual([])
    expect(filesStarted(dir), 'the edited file ran').toBeGreaterThanOrEqual(1)
    expect(policyCalls(dir), 'no policy call').toEqual([])
    expect(await slots.stop(), 'a slot held by the standalone watcher').toBe(false)
  }, 120_000)
})
