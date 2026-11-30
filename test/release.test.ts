// Pins WHEN the plugin gives its slot back (review P2-2; the spike's bar b). In run mode the
// release comes after the user's global teardown and after the last worker's real exit, never at
// onTestRunEnd: onTestRunEnd comes before both. In watch mode it comes at the end of each run, but
// only after the workers that run started have exited.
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
import { cleanupFixtures, freshQueueFixture, runFixture, startFixture, type StartedRun } from './support/fixture.js'
import { killChildren, waitFor } from './support/queue.js'
import { readHolds } from '../src/queue/index.js'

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

  const watching: StartedRun[] = []
  afterEach(async () => {
    for (const w of watching.splice(0)) {
      if (w.child.exitCode === null && w.child.signalCode === null) w.child.kill('SIGKILL')
      await w.done
    }
  })

  it('watch mode: the hold row of a run is not earlier than the last slow worker exit', async () => {
    const dir = freshQueueFixture({ opts, test: SLOW })
    const q = join(dir, 'queue')
    const w = startFixture(dir, {
      watch: true,
      args: ['two/'],
      reporters: ['--reporter=default'],
      env: { DVT_SLOW_EXIT: '300', DVT_EXIT: join(dir, 'out.exit') },
      timeoutMs: 120_000,
    })
    watching.push(w)
    await waitFor(() => readHolds(q, 0).length === 1 && exits(dir).length === 2, 30_000, 'the run to end and both workers to exit')
    const ex = exits(dir)
    const ended = lines(join(dir, 'out.iv')).map((l) => Number(l.split(' ')[2]))
    // CONTROL: the last worker exited well after the last test ended
    expect(Math.max(...ex) - Math.max(...ended)).toBeGreaterThanOrEqual(250)
    expect(Date.parse(readHolds(q, 0)[0]!.ts)).toBeGreaterThanOrEqual(Math.max(...ex))
    expect(w.child.exitCode, 'the watcher is still running').toBeNull()
  }, 120_000)
})
