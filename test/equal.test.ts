// Pins the pass-through: a run with `pool: dvitest()` gives the same results as the same run
// with vitest's default pool (cell 1, EQUAL), also with `isolate: false` (cell 1b), runs
// globalSetup and setupFiles the same way (cell 2), and with `worker: "threads"` equals the
// built-in threads pool (cell 3). Every dvitest run must show the POOL-RAN WITNESS, so a
// config that silently fell back to a built-in pool cannot pass.
import { afterAll, describe, expect, it } from 'vitest'
import { cleanupFixtures, freshFixture, runFixture, workerPids, type ConfigSpec, type RunResult } from './support/fixture.js'

afterAll(cleanupFixtures)

async function pair(test: Record<string, unknown>, args: string[] = [], env: Record<string, string> = {}) {
  const base: ConfigSpec = { test }
  const def = await runFixture(freshFixture(base), { args, env })
  const dv = await runFixture(freshFixture({ ...base, dvitest: {} }), { args, env })
  return { def, dv }
}

function expectDvitestRan(dv: RunResult) {
  expect(dv.poolCalls, 'createPoolWorker calls').toBeGreaterThanOrEqual(1)
  expect(dv.setupFiles.length).toBeGreaterThan(0)
  for (const s of dv.setupFiles) expect(s.pool).toBe('dvitest')
}

function expectEqual(def: RunResult, dv: RunResult) {
  expect(def.timedOut).toBe(false)
  expect(dv.timedOut).toBe(false)
  expect(def.json, 'the default run wrote a JSON report').not.toBeNull()
  expect(dv.json).toEqual(def.json)
  expect(dv.code).toBe(def.code)
}

const EXTRA = { include: ['extra/**/*.test.mjs'] }

describe('cell 1: EQUAL', () => {
  it('full run: same JSON and exit code; file.pool is dvitest', async () => {
    const { def, dv } = await pair({})
    expectEqual(def, dv)
    expect(def.code).toBe(1)
    expectDvitestRan(dv)
    expect(def.filePools.length).toBe(3)
    expect(new Set(def.filePools)).toEqual(new Set(['forks']))
    expect(dv.filePools.length).toBe(3)
    expect(new Set(dv.filePools)).toEqual(new Set(['dvitest']))
  })

  it('-t filtered run: same JSON and exit code; CONTROL: it differs from the full run', async () => {
    const { def, dv } = await pair({}, ['-t', 'passes'])
    expectEqual(def, dv)
    expectDvitestRan(dv)
    const full = await runFixture(freshFixture({ dvitest: {} }))
    expect(full.json).not.toEqual(dv.json)
  })

  it('single-file run: same JSON and exit code', async () => {
    const { def, dv } = await pair({}, ['tests/b.test.mjs'])
    expectEqual(def, dv)
    expect(def.code).toBe(0)
    expect(def.raw.testResults.length).toBe(1)
    expectDvitestRan(dv)
  })

  it('snapshots, a failing import and an unhandled rejection: same JSON and exit code', async () => {
    const { def, dv } = await pair(EXTRA)
    expectEqual(def, dv)
    expect(def.code).toBe(1)
    expectDvitestRan(dv)
    for (const r of [def, dv]) {
      expect(r.raw.snapshot.unmatched, 'a mismatching snapshot was seen').toBeGreaterThanOrEqual(1)
      expect(r.raw.snapshot.unchecked, 'an obsolete snapshot was seen').toBeGreaterThanOrEqual(1)
      expect(r.output).toContain('unhandled from the fixture')
      expect(r.output).toContain('does-not-exist.mjs')
    }
  })

  it('CONTROL: a -u run differs from a plain run', async () => {
    const plain = await runFixture(freshFixture({ test: EXTRA }))
    const updated = await runFixture(freshFixture({ test: EXTRA }), { args: ['-u'] })
    expect(updated.json).not.toEqual(plain.json)
  })

  it('a worker crash: both print "Worker exited unexpectedly"; same JSON and exit code', async () => {
    const { def, dv } = await pair({ include: ['crash/*.test.mjs'] })
    expectEqual(def, dv)
    expect(def.code).not.toBe(0)
    expect(def.output).toContain('Worker exited unexpectedly')
    expect(dv.output).toContain('Worker exited unexpectedly')
    expect(dv.poolCalls).toBeGreaterThanOrEqual(1)
  })

  it('CONTROL: with DVITEST_CHILD=1 the dvitest config creates no dvitest worker', async () => {
    const dv = await runFixture(freshFixture({ dvitest: {} }), { env: { DVITEST_CHILD: '1' } })
    expect(dv.poolCalls).toBe(0)
    expect(dv.setupFiles.length).toBe(3)
    for (const s of dv.setupFiles) expect(s.pool).toBe('forks')
  })
})

describe('cell 1b: ISOLATE FALSE', () => {
  it('same JSON and exit code; both reuse workers (fewer PIDs than files)', async () => {
    const { def, dv } = await pair({ include: ['isolate/*.test.mjs'], isolate: false, maxWorkers: 2 })
    expectEqual(def, dv)
    for (const r of [def, dv]) {
      expect(r.setupFiles.length).toBe(6)
      expect(workerPids(r).size, 'distinct worker PIDs').toBeLessThan(6)
    }
    expectDvitestRan(dv)
  })

  it('CONTROL: with isolate on, every file gets its own worker', async () => {
    const dv = await runFixture(freshFixture({ test: { include: ['isolate/*.test.mjs'], maxWorkers: 2 }, dvitest: {} }))
    expect(workerPids(dv).size).toBe(6)
  })
})

describe('cell 2: SETUP', () => {
  it('globalSetup runs once, setupFiles once per file, as with the default pool', async () => {
    const { def, dv } = await pair({})
    for (const r of [def, dv]) {
      expect(r.globalSetup).toBe(1)
      expect(r.setupFiles.length).toBe(3)
    }
    expectDvitestRan(dv)
  })
})

describe('cell 3: THREADS', () => {
  it('dvitest({ worker: "threads" }) equals the built-in threads pool', async () => {
    const def = await runFixture(freshFixture({ pool: 'threads' }))
    const dv = await runFixture(freshFixture({ dvitest: { worker: 'threads' } }))
    expectEqual(def, dv)
    expectDvitestRan(dv)
    for (const r of [def, dv]) for (const s of r.setupFiles) expect(s.thread).toBe(true)
  })

  it('CONTROL: the default dvitest worker is a child process, not a thread', async () => {
    const dv = await runFixture(freshFixture({ dvitest: {} }))
    expect(dv.setupFiles.length).toBe(3)
    for (const s of dv.setupFiles) {
      expect(s.thread).toBe(false)
      expect(s.childProcess).toBe(true)
    }
  })
})

// Cell 10: the run itself is unchanged with the QUEUE ON, `plugins: [dvitest()]`. The same
// EQUAL comparisons against the default pool, and each dvitest run shows it was admitted once.
describe('cell 10: EQUAL with the queue on (the plugin form)', () => {
  async function queued(test: Record<string, unknown>, args: string[] = []) {
    const def = await runFixture(freshFixture({ test }), { args })
    const dv = await runFixture(freshFixture({ test, plugin: { queue: { budget: 1 } } }), { args })
    return { def, dv }
  }

  function expectAdmitted(dv: RunResult) {
    expect(dv.admits, 'one admission').toHaveLength(1)
    expect(dv.admits[0]).toMatchObject({ bypassed: false, slot: 'normal' })
    expect(dv.holds, 'one hold row').toHaveLength(1)
  }

  const CASES: [string, Record<string, unknown>, string[]][] = [
    ['full run', {}, []],
    ['-t filtered run', {}, ['-t', 'passes']],
    ['single-file run', {}, ['tests/b.test.mjs']],
    ['snapshots, a failing import, an unhandled rejection', EXTRA, []],
    ['isolate: false', { include: ['isolate/*.test.mjs'], isolate: false, maxWorkers: 2 }, []],
  ]
  for (const [name, test, args] of CASES) {
    it(`${name}: same JSON and exit code; admitted once`, async () => {
      const { def, dv } = await queued(test, args)
      expectEqual(def, dv)
      expectDvitestRan(dv)
      expectAdmitted(dv)
    })
  }

  it('a worker crash: same JSON and exit code; admitted once', async () => {
    const { def, dv } = await queued({ include: ['crash/*.test.mjs'] })
    expectEqual(def, dv)
    expect(dv.output).toContain('Worker exited unexpectedly')
    expectAdmitted(dv)
  })

  it('CONTROL: the default run took no slot', async () => {
    const { def } = await queued({})
    expect(def.admits).toHaveLength(0)
  })
})
