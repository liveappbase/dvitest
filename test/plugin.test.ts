// Pins the plugin, `plugins: [dvitest()]`, in real vitest runs of the queue fixture: it admits
// before the user's globalSetup and holds past the last test, once per run also with two
// projects (cell 11); a sharded and a --changed run get their real spec count (cell 13); other
// reporters on the command line do not drop it (P3-1); the public seam annotate/policy works and
// never fails a run; an ancestor's slot (DVITEST_QUEUE_HELD) is honoured and handed to the
// workers, and the policy still runs for such a run (a refusal is not bypassed by setting the
// marker by hand, review P3-2c); a refused run is journaled once, marked refused; DVITEST_CHILD=1
// and a relative DVITEST_QUEUE_DIR do not get a run past a refusal (review round 2, P2-1 and P2-2);
// the plugin picks the worker from the config's pool; the pass-through form `pool: dvitest()`
// admits nothing. `dvitest run` admits once.
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { cleanupFixtures, filesStarted, freshQueueFixture, runFixture, startFixture } from './support/fixture.js'
import { killChildren, probe, slotFile, waitFor } from './support/queue.js'

afterEach(killChildren)
afterAll(cleanupFixtures)

const opts = { queue: { budget: 1, pollMs: 50 } }

describe('cell 11: where the plugin admits', () => {
  it('it admits before the user globalSetup and releases after the last test file ended', async () => {
    const r = await runFixture(freshQueueFixture({ opts }), { args: ['two/'] })
    expect(r.code).toBe(0)
    expect(r.globalSetupAt).toHaveLength(1)
    const admitted = Date.parse(r.admits[0].ts)
    const released = Date.parse(r.holds[0].ts)
    expect(admitted).toBeLessThan(r.globalSetupAt[0]!)
    // CONTROL: the comparison can come out the other way
    expect(released).toBeGreaterThan(r.globalSetupAt[0]!)
    expect(released).toBeGreaterThanOrEqual(Math.max(...r.intervals.map((i) => i[2])))
  })

  it('two projects: one admission for the whole run', async () => {
    const r = await runFixture(freshQueueFixture({ opts, projects: true }))
    expect(r.code).toBe(0)
    expect(r.intervals).toHaveLength(14)
    expect(r.admits).toHaveLength(1)
    expect(r.holds).toHaveLength(1)
    expect(r.admits[0]).toMatchObject({ specs: 14 })
  })
})

describe('cell 13: the real spec count', () => {
  it('a sharded run counts its shard', async () => {
    const r = await runFixture(freshQueueFixture({ opts }), { args: ['--shard=1/2'] })
    expect(r.code).toBe(0)
    expect(r.admits[0].specs).toBe(r.intervals.length)
    expect(r.admits[0].specs).toBe(7)
  })

  it('a --changed run counts the changed files', async () => {
    const dir = freshQueueFixture({ opts })
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...a], { cwd: dir, stdio: 'ignore' })
    git('init', '-q')
    git('add', '.')
    git('commit', '-q', '-m', 'fixture')
    appendFileSync(join(dir, 'many', 'f03.test.mjs'), '// changed\n')
    const r = await runFixture(dir, { args: ['--changed'] })
    expect(r.code).toBe(0)
    expect(r.intervals).toHaveLength(1)
    expect(r.admits[0]).toMatchObject({ specs: 1 })
  })
})

describe('P3-1: other reporters', () => {
  it('--reporter=dot: the queue still admits', async () => {
    const r = await runFixture(freshQueueFixture({ opts }), { args: ['two/'], reporters: ['--reporter=dot'] })
    expect(r.code).toBe(0)
    expect(r.admits).toHaveLength(1)
    expect(r.holds).toHaveLength(1)
  })

  it('--reporter=json --outputFile=x: the queue still admits, and the file is written', async () => {
    const dir = freshQueueFixture({ opts })
    const out = join(dir, 'x.json')
    const r = await runFixture(dir, { args: ['two/'], reporters: ['--reporter=json', `--outputFile=${out}`] })
    expect(r.code).toBe(0)
    expect(existsSync(out)).toBe(true)
    expect(r.admits).toHaveLength(1)
  })
})

describe('the public seam: annotate and policy', () => {
  it('annotate: its fields are in both journal rows', async () => {
    const r = await runFixture(freshQueueFixture({ opts, seam: true }), { args: ['two/'] })
    expect(r.code).toBe(0)
    expect(r.admits[0]).toMatchObject({ origin: 'fixture', files: 2, path: 'seen' })
    expect(r.holds[0]).toMatchObject({ origin: 'fixture', files: 2, path: 'seen' })
  })

  it('annotate cannot overwrite a field of the queue', async () => {
    const r = await runFixture(freshQueueFixture({ opts, seam: true }), { args: ['two/'], env: { DVT_ANNOTATE: 'clash' } })
    expect(r.admits[0]).toMatchObject({ origin: 'fixture', kind: 'vitest', slot: 'normal' })
    expect(r.admits[0].pid).toBeGreaterThan(0)
  })

  it('policy refuses: the run does not run, says why, and takes no slot', async () => {
    const r = await runFixture(freshQueueFixture({ opts, seam: true }), { env: { DVT_POLICY: 'refuse-big' } })
    expect(r.code).not.toBe(0)
    expect(r.output).toContain('a big run goes to CI')
    expect(r.intervals).toHaveLength(0)
    // ONE row, marked refused, with the annotate fields and the spec count; no hold row
    expect(r.admits).toEqual([expect.objectContaining({ refused: true, refusal: 'a big run goes to CI', kind: 'vitest', origin: 'fixture', specs: 14 })])
    expect(r.admits[0].slot).toBeUndefined()
    expect(r.holds).toHaveLength(0)
  })

  it('CONTROL: the same policy admits a small run', async () => {
    const r = await runFixture(freshQueueFixture({ opts, seam: true }), { args: ['two/'], env: { DVT_POLICY: 'refuse-big' } })
    expect(r.code).toBe(0)
    expect(r.admits[0]).toMatchObject({ slot: 'normal' })
    expect(r.admits[0].refused).toBeUndefined()
  })

  it('a policy that throws: the run is admitted, and the row names the error kind', async () => {
    const r = await runFixture(freshQueueFixture({ opts, seam: true }), { args: ['two/'], env: { DVT_POLICY: 'throw' } })
    expect(r.code).toBe(0)
    expect(r.admits[0]).toMatchObject({ slot: 'normal', policyError: 'RangeError' })
  })

  it('an annotate that throws: the run is admitted, and the row names the error kind', async () => {
    const r = await runFixture(freshQueueFixture({ opts, seam: true }), { args: ['two/'], env: { DVT_ANNOTATE: 'throw' } })
    expect(r.code).toBe(0)
    expect(r.admits[0]).toMatchObject({ slot: 'normal', annotateError: 'TypeError' })
    expect(r.admits[0].origin).toBeUndefined()
  })
})

describe('an ancestor holds the slot (DVITEST_QUEUE_HELD)', () => {
  it('an admitted run hands the marker to its workers', async () => {
    const r = await runFixture(freshQueueFixture({ opts }), { args: ['two/'] })
    expect(r.heldEnv, 'the marker names the kind of slot held').toEqual(['normal', 'normal'])
  })

  it('with the marker set the run takes no slot of its own, and is journaled as inherited', async () => {
    const dir = freshQueueFixture({ opts })
    const q = join(dir, 'queue')
    const run = startFixture(dir, { args: ['two/'], env: { DVITEST_QUEUE_HELD: '1', DVT_SLEEP: '1500' } })
    await waitFor(() => filesStarted(dir) > 0, 20_000, 'the run to start its files')
    expect(probe(slotFile(q, 'slot-0'))).not.toBe('held')
    expect(probe(slotFile(q, 'fast-0'))).not.toBe('held')
    const r = await run.done
    expect(r.code).toBe(0)
    expect(r.admits).toEqual([expect.objectContaining({ kind: 'vitest:inherited', bypassed: false })])
    expect(r.holds).toHaveLength(0)
  })

  it('with the marker set the policy still runs: a big run is refused, and journaled as refused', async () => {
    const r = await runFixture(freshQueueFixture({ opts, seam: true }), { env: { DVITEST_QUEUE_HELD: '1', DVT_POLICY: 'refuse-big' } })
    expect(r.code).not.toBe(0)
    expect(r.output).toContain('a big run goes to CI')
    expect(r.intervals).toHaveLength(0)
    expect(r.admits).toEqual([expect.objectContaining({ refused: true, kind: 'vitest:inherited', specs: 14 })])
    expect(r.holds).toHaveLength(0)
  })

  it('CONTROL: with the marker set the same policy lets a small run in, journaled as inherited', async () => {
    const r = await runFixture(freshQueueFixture({ opts, seam: true }), { args: ['two/'], env: { DVITEST_QUEUE_HELD: '1', DVT_POLICY: 'refuse-big' } })
    expect(r.code).toBe(0)
    expect(r.admits).toEqual([expect.objectContaining({ kind: 'vitest:inherited', origin: 'fixture' })])
  })

  it('a run started IN THE SAME PROCESS by an admitted run (its globalSetup starts vitest) takes no slot: one inherited row, no wait (round 4, P1-1)', async () => {
    // budget 1: a nested run that queued would wait for its own parent's slot until the bound,
    // then take the overflow slot
    const o = { queue: { budget: 1, pollMs: 50, maxWaitMs: 4000 } }
    const inner = freshQueueFixture({ opts: o })
    const outer = freshQueueFixture({ opts: o, test: { globalSetup: ['./nested-gs.mjs'] } })
    writeFileSync(join(outer, 'nested-gs.mjs'), [
      `import { startVitest } from 'vitest/node'`,
      `export default async function () {`,
      `  const v = await startVitest('test', [], { root: ${JSON.stringify(inner)}, config: ${JSON.stringify(join(inner, 'vitest.config.mjs'))}, watch: false, reporters: ['dot'] })`,
      `  await v.close()`,
      `}`,
    ].join('\n'))
    const r = await runFixture(outer, { args: ['two/'], timeoutMs: 90_000 })
    expect(r.code, r.output).toBe(0)
    // the nested run's workers get this run's env, so its 14 files are journaled with its 2
    expect(r.intervals, 'the nested run\'s 14 files and its own 2').toHaveLength(16)
    expect(r.admits.map((a) => [a.kind, a.slot, a.forced, a.waitedS])).toEqual([
      ['vitest', 'normal', undefined, 0],
      ['vitest:inherited', undefined, undefined, 0],
    ])
    expect(r.output).not.toContain('waiting for a slot')
  }, 120_000)

  it('CONTROL: without the marker the same run holds slot-0', async () => {
    const dir = freshQueueFixture({ opts })
    const q = join(dir, 'queue')
    const run = startFixture(dir, { args: ['two/'], env: { DVT_SLEEP: '1500' } })
    await waitFor(() => probe(slotFile(q, 'slot-0')) === 'held', 20_000, 'the run to hold slot-0')
    expect((await run.done).code).toBe(0)
  })
})

describe('the pool the plugin sets', () => {
  it("the config's pool: 'threads' gives a threads worker", async () => {
    const r = await runFixture(freshQueueFixture({ opts, test: { pool: 'threads' } }), { args: ['two/'] })
    expect(r.code).toBe(0)
    expect(r.kinds).toEqual(['thread', 'thread'])
    expect(r.poolCalls).toBeGreaterThanOrEqual(1)
  })

  it('CONTROL: no pool in the config gives a forks worker', async () => {
    const r = await runFixture(freshQueueFixture({ opts }), { args: ['two/'] })
    expect(r.kinds).toEqual(['fork', 'fork'])
    expect(r.poolCalls).toBeGreaterThanOrEqual(1)
  })

  it("a config pool dvitest cannot run (vmThreads) is refused with a message", async () => {
    const r = await runFixture(freshQueueFixture({ opts, test: { pool: 'vmThreads' } }), { args: ['two/'] })
    expect(r.code).not.toBe(0)
    expect(r.output).toMatch(/dvitest.*vmThreads/)
  })
})

describe('a hand-set env does not get past a refusal (review round 2, P2-2)', () => {
  it('under DVITEST_CHILD=1 the plugin form runs the built-in pool, takes no slot, and is journaled as inherited', async () => {
    const dir = freshQueueFixture({ opts })
    const q = join(dir, 'queue')
    const run = startFixture(dir, { args: ['two/'], env: { DVITEST_CHILD: '1', DVT_SLEEP: '1500' } })
    await waitFor(() => filesStarted(dir) > 0, 20_000, 'the run to start its files')
    expect(probe(slotFile(q, 'slot-0'))).not.toBe('held')
    expect(probe(slotFile(q, 'fast-0'))).not.toBe('held')
    const r = await run.done
    expect(r.code).toBe(0)
    expect(r.intervals).toHaveLength(2)
    expect(r.poolCalls).toBe(0)
    expect(r.admits).toEqual([expect.objectContaining({ kind: 'vitest:inherited', bypassed: false, specs: 2 })])
    expect(r.holds).toHaveLength(0)
  })

  it('under DVITEST_CHILD=1 a refusing policy still stops the run, and the refusal is journaled', async () => {
    const r = await runFixture(freshQueueFixture({ opts, seam: true }), { env: { DVITEST_CHILD: '1', DVT_POLICY: 'refuse-big' } })
    expect(r.code).not.toBe(0)
    expect(r.output).toContain('a big run goes to CI')
    expect(r.intervals).toHaveLength(0)
    expect(r.admits).toEqual([expect.objectContaining({ refused: true, specs: 14 })])
  })

  it('CONTROL: under DVITEST_CHILD=1 the same policy lets a small run in', async () => {
    const r = await runFixture(freshQueueFixture({ opts, seam: true }), { args: ['two/'], env: { DVITEST_CHILD: '1', DVT_POLICY: 'refuse-big' } })
    expect(r.code).toBe(0)
    expect(r.intervals).toHaveLength(2)
  })

  it('with DVITEST_QUEUE_DIR relative a refusing policy still stops the run', async () => {
    const r = await runFixture(freshQueueFixture({ opts, seam: true }), { env: { DVITEST_QUEUE_DIR: 'rel/q', DVT_POLICY: 'refuse-big' } })
    expect(r.code).not.toBe(0)
    expect(r.output).toContain('a big run goes to CI')
    expect(r.intervals).toHaveLength(0)
  })

  it('CONTROL: with DVITEST_QUEUE_DIR relative the same policy lets a small run in, unqueued', async () => {
    const r = await runFixture(freshQueueFixture({ opts, seam: true }), { args: ['two/'], env: { DVITEST_QUEUE_DIR: 'rel/q', DVT_POLICY: 'refuse-big' } })
    expect(r.code).toBe(0)
    expect(r.intervals).toHaveLength(2)
    expect(r.output).toContain('running unqueued')
  })
})

describe('the forms without a queue', () => {

  it('pool: dvitest() is the pass-through pool: it admits nothing', async () => {
    const r = await runFixture(freshQueueFixture({ form: 'pool', opts }), { args: ['two/'] })
    expect(r.code).toBe(0)
    expect(r.poolCalls).toBeGreaterThanOrEqual(1)
    expect(r.admits).toHaveLength(0)
  })
})

describe('dvitest run', () => {
  it('admits once, on a config without dvitest', async () => {
    const r = await runFixture(freshQueueFixture({ form: 'none' }), { cli: 'dvitest', args: ['two/'] })
    expect(r.code).toBe(0)
    expect(r.admits).toHaveLength(1)
    expect(r.holds).toHaveLength(1)
  })

  it('admits once, on a config that already has the plugin', async () => {
    const r = await runFixture(freshQueueFixture({ opts }), { cli: 'dvitest', args: ['two/'] })
    expect(r.code).toBe(0)
    expect(r.admits).toHaveLength(1)
  })
})
