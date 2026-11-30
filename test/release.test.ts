// Pins WHEN the plugin gives its slot back (review P2-2; the spike's bar b). The release comes
// after the user's global teardown and after the last worker's real exit, never at onTestRunEnd:
// onTestRunEnd comes before both. (Watch mode takes no slot: test/watch.test.ts.)
//
// Two injections make the order visible. A global teardown that takes 300 ms and looks at
// slot-0 from the vitest main process (fixture global-setup.mjs, DVT_TEARDOWN), and workers that
// take 300 ms to exit after vitest's SIGTERM (fixture slow-exit.mjs, DVT_SLOW_EXIT). Each cell
// first checks its injection worked (the CONTROLS): the teardown's look can see a lock both held
// and free in that process, and each worker's exit came well after its test ended, so a release
// at the run's end would come before it.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { cleanupFixtures, freshQueueFixture, runFixture } from './support/fixture.js'
import { killChildren } from './support/queue.js'

afterEach(killChildren)
afterAll(cleanupFixtures)

const opts = { queue: { budget: 1, pollMs: 50 } }
const SLOW = { setupFiles: ['./slow-exit.mjs'] }

function lines(file: string): string[] {
  try {
    return readFileSync(file, 'utf8').split('\n').filter(Boolean)
  } catch {
    return []
  }
}

/** The workers' exit stamps: the epoch ms each slow worker exited at (or just before). */
const exits = (dir: string) => lines(join(dir, 'out.exit')).map((l) => Number(l.split(' ')[1]))

describe('run mode: the release comes after the global teardown', () => {
  it('the teardown sees slot-0 held, and the hold row is not earlier than the teardown', async () => {
    const dir = freshQueueFixture({ opts })
    const out = join(dir, 'out.teardown')
    const r = await runFixture(dir, { args: ['two/'], env: { DVT_TEARDOWN: out } })
    expect(r.code).toBe(0)
    const [check, look] = lines(out)
    // CONTROL: a look from this process can tell held from free
    expect(check).toBe('probe-ok')
    const [state, at] = look!.split(' ')
    // CONTROL: the teardown came well after the last test ended, so a release at run end is earlier
    expect(Number(at) - Math.max(...r.intervals.map((i) => i[2]))).toBeGreaterThanOrEqual(250)
    expect(state, 'slot-0 during the global teardown').toBe('held')
    expect(r.holds).toHaveLength(1)
    expect(Date.parse(r.holds[0].ts)).toBeGreaterThanOrEqual(Number(at))
  })
})

describe('the release comes after the last worker has exited', () => {
  it('run mode: the hold row is not earlier than the last slow worker exit', async () => {
    const dir = freshQueueFixture({ opts, test: SLOW })
    const r = await runFixture(dir, { args: ['two/'], env: { DVT_SLOW_EXIT: '300', DVT_EXIT: join(dir, 'out.exit') } })
    expect(r.code).toBe(0)
    const ex = exits(dir)
    expect(ex, 'each worker wrote its exit stamp').toHaveLength(2)
    // CONTROL: the last worker exited well after the last test ended
    expect(Math.max(...ex) - Math.max(...r.intervals.map((i) => i[2]))).toBeGreaterThanOrEqual(250)
    expect(r.holds).toHaveLength(1)
    expect(Date.parse(r.holds[0].ts)).toBeGreaterThanOrEqual(Math.max(...ex))
  })
})
