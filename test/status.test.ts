// Pins `dvitest status` (cell 9) on a queue dir with known contents: the held slots with their
// kind (normal, overflow, fast), each holder's pid and label; the runs waiting; and the last 24 h
// of waits from the journal; a refused run, a watch run (not queued) and a run of no test file
// are each counted on a line of their own, never as an admission.
// A live holder's pid is shown as alive and NOT checked for reuse (a pid can be reused by another process; status does not tell them apart); a holder whose pid is
// gone says so. CONTROL: an empty queue dir says that nothing is held, nobody waits
// and nothing was admitted.
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { recordAdmit } from '../src/queue/index.js'
import { recordWatch } from '../src/queue/record.js'
import { cleanupFixtures, REPO } from './support/fixture.js'
import { holder, killChildren, queueDir, slotFile, waiter, waitFor } from './support/queue.js'

afterEach(killChildren)
afterAll(cleanupFixtures)

function status(dir: string): { code: number | null; out: string } {
  const r = spawnSync(process.execPath, [join(REPO, 'dist', 'bin', 'dvitest.js'), 'status'], {
    env: { ...process.env, DVITEST_QUEUE_DIR: dir, DVITEST_QUEUE_SLOTS: '1', NO_COLOR: '1' },
    encoding: 'utf8',
  })
  return { code: r.status, out: r.stdout + r.stderr }
}

const row = (agoMs: number, waitedS: number) => ({
  at: Date.now() - agoMs,
  waitedMs: waitedS * 1000,
  budget: 1,
  load1: 1,
  kind: 'vitest',
  bypassed: false,
  slot: 'normal' as const,
})

describe('cell 9: dvitest status', () => {
  it('names the held slots with their kind, the waiting runs and 24 h of waits', async () => {
    const dir = queueDir()
    const normal = await holder('dvitest', dir, { budget: 1, label: 'a big run' })
    const overflow = await holder('dvitest', dir, { budget: 2, from: 1, label: 'a forced run' })
    const fast = await holder('dvitest', dir, { budget: 0, fast: true, label: 'a small run' })
    const w = waiter(dir, 1, true, 3_600_000, 'a waiting run')
    await waitFor(() => w.out().includes('waiting for a slot'), 10_000, 'the waiter to wait')
    recordAdmit(dir, row(60_000, 0))
    recordAdmit(dir, row(120_000, 10))
    recordAdmit(dir, row(180_000, 100))
    recordAdmit(dir, row(2 * 86_400_000, 999))
    const s = status(dir)
    expect(s.code).toBe(0)
    const lines = s.out.split('\n')
    const line = (name: string) => lines.find((l) => l.includes(name)) ?? ''
    expect(line('slot-0')).toMatch(/slot-0\s+normal\s/)
    expect(line('slot-0')).toContain(`pid ${normal.pid}`)
    expect(line('slot-0')).toContain('a big run')
    expect(line('slot-1')).toMatch(/slot-1\s+overflow\s/)
    expect(line('slot-1')).toContain(`pid ${overflow.pid}`)
    expect(line('fast-0')).toMatch(/fast-0\s+fast\s/)
    expect(line('fast-0')).toContain(`pid ${fast.pid}`)
    expect(s.out).toMatch(/waiting: 1/)
    expect(line('a waiting run')).toContain(`pid ${w.pid}`)
    expect(s.out).toContain('last 24h: 3 admissions, 2 of them waited')
    expect(s.out).toMatch(/p50 10s/)
    // the 2-day-old row's 999 s wait is outside the 24 h: it would be the max. Read on its own line, not the whole
    // output, whose pids may hold any digits (pid 79993 once failed `not.toContain('999')`)
    expect(line('waited:')).toMatch(/max 100s$/)
  })

  it('a refused run is counted on a line of its own, never as an admission', () => {
    const dir = queueDir()
    recordAdmit(dir, row(60_000, 5))
    recordAdmit(dir, row(120_000, 0))
    recordAdmit(dir, { budget: 1, kind: 'vitest', bypassed: false, refused: 'a big run goes to CI' })
    const s = status(dir)
    expect(s.out).toContain('last 24h: 2 admissions, 1 of them waited')
    expect(s.out).toMatch(/refused:\s+1\s/)
  })

  it('watch runs are counted on a line of their own, with their run time, never as admissions', () => {
    const dir = queueDir()
    recordAdmit(dir, row(60_000, 5))
    recordWatch(dir, 1, 'vitest', Date.now() - 50_000, 12_000, { specs: 3 })
    recordWatch(dir, 1, 'vitest', Date.now() - 40_000, 8_000, { specs: 1 })
    const s = status(dir)
    expect(s.out).toContain('last 24h: 1 admission, 1 of them waited')
    expect(s.out).toMatch(/watch:\s+2 runs, 20s\s/)
  })

  it('a run of no test file is counted on a line of its own, never as an admission (round 4, P2-1)', () => {
    const dir = queueDir()
    recordAdmit(dir, row(60_000, 5))
    recordAdmit(dir, { budget: 1, kind: 'vitest', bypassed: false, unqueued: true, fields: { specs: 0 } })
    const s = status(dir)
    expect(s.out).toContain('last 24h: 1 admission, 1 of them waited')
    expect(s.out).toMatch(/no files:\s+1\s/)
  })

  it('CONTROL: with no refusal there is no refused line', () => {
    const dir = queueDir()
    recordAdmit(dir, row(60_000, 5))
    expect(status(dir).out).not.toMatch(/refused/)
  })

  it('a live holder pid is shown as alive, not checked for reuse', async () => {
    const dir = queueDir()
    const h = await holder('dvitest', dir, { budget: 1, label: 'a big run' })
    const line = status(dir).out.split('\n').find((l) => l.includes('slot-0')) ?? ''
    expect(line).toContain(`pid ${h.pid} alive (not checked for reuse)`)
  })

  it('CONTROL: a holder stamp that names a pid that is gone says gone, not alive', async () => {
    const dir = queueDir()
    await holder('dvitest', dir, { budget: 1, label: 'a big run' })
    const gone = spawnSync(process.execPath, ['-e', '']).pid!
    // the lock decides busy and the file only labels it: rewrite the label, the lock stays
    writeFileSync(slotFile(dir, 'slot-0'), JSON.stringify({ pid: gone, since: Date.now(), what: 'a big run' }))
    const line = status(dir).out.split('\n').find((l) => l.includes('slot-0')) ?? ''
    expect(line).toContain(`pid ${gone} (gone`)
    expect(line).not.toContain('alive')
  })

  it('CONTROL: an empty queue dir', () => {
    const s = status(queueDir())
    expect(s.code).toBe(0)
    expect(s.out).toContain('no slot is held')
    expect(s.out).toContain('nobody is waiting')
    expect(s.out).toContain('no admissions recorded yet')
  })
})
