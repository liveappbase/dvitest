// Pins the journals and the fail-open rule with real vitest runs of the queue fixture (cells 6
// and 8): one admit row and one hold row per real admission, each naming the slot kind and the
// spec count; a killed run writes no hold row; a journal that cannot be written never fails a
// run; and a queue that cannot be used lets the run go on and says so once. J1/J2 (step 4): the hold
// row says how the run ended, `dvitest.result` "passed" for a green run and "failed" for the same
// fixture with one failing test (each the other's control). J3: Ctrl-C (SIGINT to vitest) during
// the run: vitest exits 130 with no run end, and the hold row written at exit says "interrupted".
// J4: a globalSetup teardown that throws after green tests: exit 1 and ONE hold row, "failed"
// (vitest sets the code after its onClose hooks); CONTROL: the same run, teardown fine, "passed".
// The run's files (FF), captured before the teardown, are on the row in both. J1/J2 carry them too.
// J5: a run of 2 files that waits (slot-0 and the fast lane held): its waiting file says `files: 2`,
// `local: true`, `targets: []`.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { cleanupFixtures, freshQueueFixture, runFixture, startFixture } from './support/fixture.js'
import { holder, kill, killChildren, probe, slotFile, waitFor } from './support/queue.js'

afterEach(killChildren)
afterAll(cleanupFixtures)

const queued = () => freshQueueFixture({ opts: { queue: { budget: 1, pollMs: 50 } } })
const count = (text: string, needle: string) => text.split(needle).length - 1
/** The complete rows in a journal file so far (a row ends with its newline); 0 when it is absent. */
const rows = (file: string): number => {
  try {
    return count(readFileSync(file, 'utf8'), '\n')
  } catch {
    return 0
  }
}

describe('cell 6: journals', () => {
  it('one admit row and one hold row per admission, with the slot kind and the spec count', async () => {
    const dir = queued()
    const r = await runFixture(dir, { args: ['two/'] })
    expect(r.code).toBe(0)
    expect(r.admits).toHaveLength(1)
    expect(r.admits[0]).toMatchObject({ kind: 'vitest', bypassed: false, budget: 1, slot: 'normal', specs: 2, waitedS: 0 })
    expect(typeof r.admits[0].pid).toBe('number')
    expect(r.holds).toHaveLength(1)
    expect(r.holds[0]).toMatchObject({ admitted: r.admits[0].ts, kind: 'vitest', slot: 'normal', specs: 2, pid: r.admits[0].pid })
    expect(r.holds[0].heldS).toBeGreaterThanOrEqual(0)
  })

  it('a killed run: an admit row, no hold row, and the slot is free', async () => {
    const dir = queued()
    const q = join(dir, 'queue')
    const run = startFixture(dir, { args: ['two/'], env: { DVT_SLEEP: '20000' } })
    // The run takes the slot's lock FIRST and writes its admit row AFTER, so a held slot does not
    // mean the row is there yet: a busy host can be killed in between. Kill only once both are.
    await waitFor(() => probe(slotFile(q, 'slot-0')) === 'held' && rows(join(q, 'admits.jsonl')) === 1, 20_000, 'the run to hold slot-0 and journal its admission')
    run.child.kill('SIGKILL')
    const r = await run.done
    expect(r.signal).toBe('SIGKILL')
    expect(r.admits).toHaveLength(1)
    expect(r.holds).toHaveLength(0)
    expect(probe(slotFile(q, 'slot-0'))).toBe('free')
  })

  it('a journal that cannot be written never fails the run, and the run still holds its slot', async () => {
    const dir = queued()
    const q = join(dir, 'queue')
    mkdirSync(join(q, 'admits.jsonl'), { recursive: true })
    mkdirSync(join(q, 'holds.jsonl'), { recursive: true })
    const run = startFixture(dir, { args: ['two/'], env: { DVT_SLEEP: '1500' } })
    await waitFor(() => probe(slotFile(q, 'slot-0')) === 'held', 20_000, 'the run to hold slot-0')
    const r = await run.done
    expect(r.code).toBe(0)
    expect(r.intervals).toHaveLength(2)
    expect(r.output).not.toContain('running unqueued')
  })
})

describe('cell 8: fail open', () => {
  it('an unusable queue dir: the run goes on, and says so once', async () => {
    const dir = queued()
    const q = join(dir, 'queue')
    mkdirSync(q, { recursive: true })
    writeFileSync(join(q, 'slots'), 'not a directory')
    const r = await runFixture(dir, { args: ['two/'] })
    expect(r.code).toBe(0)
    expect(r.intervals).toHaveLength(2)
    expect(count(r.output, 'running unqueued')).toBe(1)
    expect(r.admits).toHaveLength(1)
    expect(r.admits[0]).toMatchObject({ bypassed: true })
  })

  it('CONTROL: a usable queue dir says nothing', async () => {
    const r = await runFixture(queued(), { args: ['two/'] })
    expect(r.code).toBe(0)
    expect(count(r.output, 'running unqueued')).toBe(0)
    expect(count(r.output, 'dvitest:')).toBe(0)
  })
})

describe('J1/J2: the hold row says how the run ended', () => {
  it('J1: a passing run: dvitest.result "passed"', async () => {
    const r = await runFixture(queued(), { args: ['two/'] })
    expect(r.code).toBe(0)
    expect(r.holds).toHaveLength(1)
    expect(r.holds[0].dvitest).toEqual({ result: 'passed', files: { 'two/g1.test.mjs': 'passed', 'two/g2.test.mjs': 'passed' } })
  })

  it('J2: the same fixture with one failing test: dvitest.result "failed"', async () => {
    const dir = queued()
    writeFileSync(join(dir, 'two', 'g3.test.mjs'), "import { expect, test } from 'vitest'\n\ntest('g3 fails', () => expect(1).toBe(2))\n")
    const r = await runFixture(dir, { args: ['two/'] })
    expect(r.code).toBe(1)
    expect(r.holds).toHaveLength(1)
    expect(r.holds[0].dvitest).toEqual({ result: 'failed', files: { 'two/g1.test.mjs': 'passed', 'two/g2.test.mjs': 'passed', 'two/g3.test.mjs': 'failed' } })
  })

  it('J3: Ctrl-C during the run: exit 130, and the hold row says "interrupted"', async () => {
    const dir = queued()
    const q = join(dir, 'queue')
    const run = startFixture(dir, { args: ['two/'], env: { DVT_SLEEP: '20000' } })
    await waitFor(() => probe(slotFile(q, 'slot-0')) === 'held' && rows(join(q, 'admits.jsonl')) === 1, 20_000, 'the run to hold slot-0 and journal its admission')
    run.child.kill('SIGINT')
    const r = await run.done
    expect(r.code).toBe(130)
    expect(r.holds).toHaveLength(1)
    expect(r.holds[0].dvitest).toEqual({ result: 'interrupted' })
  })

  it('J4: a globalSetup teardown that throws after green tests: exit 1, one hold row "failed"; CONTROL teardown fine: "passed"', async () => {
    for (const [env, code, want] of [[{ DVT_TEARDOWN_THROW: '1' }, 1, 'failed'], [{}, 0, 'passed']] as const) {
      const dir = queued()
      const r = await runFixture(dir, { args: ['two/'], env: { ...env } })
      expect(r.code, r.output).toBe(code)
      expect(r.holds, JSON.stringify(env)).toHaveLength(1)
      // the files were captured before the teardown: they survive either exit status
      expect(r.holds[0].dvitest, JSON.stringify(env)).toEqual({ result: want, files: { 'two/g1.test.mjs': 'passed', 'two/g2.test.mjs': 'passed' } })
    }
  })

  it('J5: a run of 2 files that waits (slot-0 and the fast lane held): its waiting file says files 2, local true, targets []', async () => {
    const dir = queued()
    const q = join(dir, 'queue')
    // a small run takes a free slot or the fast lane: hold both
    const h = await holder('dvitest', q, { budget: 1 })
    const f = await holder('dvitest', q, { budget: 1, fast: true })
    expect([h.answer.held, f.answer.held]).toEqual([true, true])
    const run = startFixture(dir, { args: ['two/'] })
    const waitingFile = (): string | undefined => {
      try {
        return readdirSync(join(q, 'waiting')).find((n) => n.startsWith('w-'))
      } catch {
        return undefined
      }
    }
    await waitFor(() => waitingFile() !== undefined, 20_000, 'the run to wait')
    const label = JSON.parse(readFileSync(join(q, 'waiting', waitingFile()!), 'utf8')) as Record<string, unknown>
    await kill(h)
    await kill(f)
    const r = await run.done
    expect(r.code, r.output).toBe(0)
    expect(label).toMatchObject({ kind: 'vitest', files: 2, local: true, targets: [] })
  })
})
