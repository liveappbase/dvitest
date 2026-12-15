// Pins that a fast lane which cannot be made or opened is ABSENT, never a way past the queue. A
// slots folder made in advance and not writable (mode 0555) holds slot-0 .. slot-<budget> and no
// fast-0: when every one of them is held, a small run cannot create fast-0 (EACCES). It must then
// WAIT for a normal slot as a big run does (and take the overflow slot past the bound), never run
// unqueued with no cap. The holders are processes of their own; so is the small run.
//
//   CONTROL: the same folder with fast-0 made in advance and writable: the small run takes the
//            fast lane at once.
//   CONTROL 2: a NORMAL slot that cannot be opened is still a bypass, as before: a queue that
//            answered "busy" for a folder it cannot write would make a run wait for ever.
//
// Skipped as root: root ignores a folder's mode, so a folder that refuses root cannot be made.
import { accessSync, chmodSync, constants, mkdirSync, writeFileSync } from 'node:fs'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { admit, readAdmits } from '../src/queue/index.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'
import { holder, kill, killChildren, sleep, slotFile, waiter, waitFor } from './support/queue.js'
import { tidyQueueDir } from './support/tidy.js'

const isRoot = process.getuid?.() === 0
const made: string[] = []
afterEach(killChildren)
afterAll(() => {
  for (const d of made.splice(0)) tidyQueueDir(d)
})
afterAll(cleanupFixtures)

const slots = (q: string): string => slotFile(q, '')

/** A queue at budget 1 whose slot-0 and overflow slot-1 are held by processes of their own, and
 *  whose slots folder is then made read-only. */
async function lockedDown(o: { fastFile: boolean }) {
  const q = tempDir()
  made.push(q)
  const normal = await holder('dvitest', q, { budget: 1, label: 'a big run' })
  expect(normal.answer).toMatchObject({ held: true, index: 0 })
  const overflow = await holder('dvitest', q, { budget: 2, from: 1, label: 'an overflow run' })
  expect(overflow.answer).toMatchObject({ held: true, index: 1 })
  if (o.fastFile) writeFileSync(slotFile(q, 'fast-0'), '', { mode: 0o600 })
  chmodSync(slots(q), 0o555)
  // the precondition: this folder really refuses a new file, or the cell measures nothing
  expect(() => accessSync(slots(q), constants.W_OK)).toThrow()
  return { q, normal }
}

describe.skipIf(isRoot)('a fast lane that cannot be opened is absent, not a bypass', () => {
  it('slots/ 0555, every slot held, no fast-0: a small run WAITS, and is admitted when a normal slot frees', async () => {
    const { q, normal } = await lockedDown({ fastFile: false })
    try {
      const w = waiter(q, 1, true, 600_000, 'a small run')
      await waitFor(() => /waiting for a slot|bypassed|admitted/.test(w.out()), 20_000, 'the small run to answer')
      await sleep(500)
      expect(w.out(), 'no bypass line').not.toContain('bypassed')
      expect(w.out(), 'it waits').toContain('waiting for a slot')
      expect(w.out(), 'it is not admitted while every slot is held').not.toContain('admitted ')
      expect(readAdmits(q, 0), 'no row while it waits (a bypass writes one)').toEqual([])

      await kill(normal)
      await waitFor(() => w.out().includes('admitted normal 0'), 20_000, 'the small run to take slot-0')
      const rows = readAdmits(q, 0)
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ slot: 'normal', bypassed: false })
    } finally {
      chmodSync(slots(q), 0o755)
    }
  })

  it('CONTROL: the same folder with fast-0 made in advance and writable: the small run takes the fast lane at once', async () => {
    const { q } = await lockedDown({ fastFile: true })
    try {
      const w = waiter(q, 1, true, 600_000, 'a small run')
      await waitFor(() => /admitted|bypassed/.test(w.out()), 20_000, 'the small run to answer')
      expect(w.out()).toContain('admitted fast -1')
      expect(w.out()).not.toContain('waiting for a slot')
      expect(readAdmits(q, 0)[0]).toMatchObject({ slot: 'fast', bypassed: false })
    } finally {
      chmodSync(slots(q), 0o755)
    }
  })

  it('CONTROL 2: a normal slot that cannot be opened is still a bypass, for a small run too', async () => {
    const q = tempDir()
    made.push(q)
    mkdirSync(slots(q))
    chmodSync(slots(q), 0o555)
    try {
      expect(() => accessSync(slots(q), constants.W_OK)).toThrow()
      const lines: string[] = []
      const a = await admit({ dir: q, budget: 1, small: true, heartbeatMs: 60_000, pollMs: 50, maxWaitMs: 600_000, onLine: (l) => lines.push(l) })
      expect(a.bypassed).toBe(true)
      expect(lines).toHaveLength(1)
      expect(lines[0]).toMatch(/admission bypassed \(slot file .*slot-0 cannot be opened \(EACCES\)\)/)
    } finally {
      chmodSync(slots(q), 0o755)
    }
  })
})
