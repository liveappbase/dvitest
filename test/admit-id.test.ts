// Pins admit()'s `ts`: the admission row's own `ts`, so a consumer that links rows to their
// holder (`<pid>@<ts>`) can name an admission without reading the journal back. The cells read
// admits.jsonl itself: the returned `ts` must be the one in the row admit() appended, and two
// admissions must carry two values, each matching its own row. A row's `pid` is process.pid.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { admit } from '../src/queue/index.js'
import { cleanupFixtures } from './support/fixture.js'
import { queueDir, sleep } from './support/queue.js'

afterAll(cleanupFixtures)

const quiet = { heartbeatMs: 60_000, pollMs: 50, onLine: () => {} }

/** Every row of admits.jsonl, read from the file. */
function rows(dir: string): { ts: string; pid: number }[] {
  let raw = ''
  try {
    raw = readFileSync(join(dir, 'admits.jsonl'), 'utf8')
  } catch {
    return []
  }
  return raw
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as { ts: string; pid: number })
}

describe("admit() returns its row's ts", () => {
  it('the returned ts is the ts of the row admit() appended, and the row is this process', async () => {
    const dir = queueDir()
    const a = await admit({ dir, budget: 1, ...quiet })
    const written = rows(dir)
    expect(written).toHaveLength(1)
    expect(a.ts).toBe(written[0]?.ts)
    expect(written[0]?.pid).toBe(process.pid)
    a.release()
  })

  it("with the caller's clock, the ts is that clock's time as the row wrote it, not a fresh reading", async () => {
    const dir = queueDir()
    const at = Date.parse('2001-02-03T04:05:06.789Z')
    const a = await admit({ dir, budget: 1, ...quiet, now: () => at })
    const written = rows(dir)
    expect(written[0]?.ts).toBe('2001-02-03T04:05:06.789Z')
    expect(a.ts).toBe(written[0]?.ts)
    a.release()
  })

  it('CONTROL: two admissions return two different ts values, each matching its own row', async () => {
    const dir = queueDir()
    const first = await admit({ dir, budget: 2, ...quiet })
    const afterFirst = rows(dir)
    // the row's ts has millisecond resolution: two admissions in one millisecond share it
    await sleep(5)
    const second = await admit({ dir, budget: 2, ...quiet })
    const afterSecond = rows(dir)
    expect(afterFirst).toHaveLength(1)
    expect(afterSecond).toHaveLength(2)
    expect(first.ts).toBe(afterFirst[0]?.ts)
    expect(second.ts).toBe(afterSecond[1]?.ts)
    expect(first.ts).not.toBe(second.ts)
    first.release()
    second.release()
  })

  it('a bypassed admission returns the ts of its bypass row', async () => {
    const dir = queueDir()
    const a = await admit({
      dir,
      budget: 1,
      ...quiet,
      acquire: () => {
        throw new Error('the queue is broken')
      },
    })
    const written = rows(dir)
    expect(a.bypassed).toBe(true)
    expect(written).toHaveLength(1)
    expect(a.ts).toBe(written[0]?.ts)
  })

  it('an aborted admission wrote no row and returns a null ts', async () => {
    const dir = queueDir()
    const stop = new AbortController()
    stop.abort()
    const a = await admit({ dir, budget: 1, ...quiet, signal: stop.signal })
    expect(a.aborted).toBe(true)
    expect(rows(dir)).toHaveLength(0)
    expect(a.ts).toBeNull()
  })
})
