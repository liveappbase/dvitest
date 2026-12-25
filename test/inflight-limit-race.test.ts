// Pins THE SEND DECISION of a target's limit across REAL PROCESSES that share one temporary queue
// folder and real kernel locks (each run is dvitest's own remoteRun on dist, in a process of its own:
// support/limit-runner.mjs; targets box-a (limited) and box-b (not) from a machine file with a
// limits.json beside it):
// - THE RACE AT DISPATCH, N=1: run 1 pauses after its count, before its ticket (it holds the short
//   lock); run 2 reaches the short lock and waits on it; run 1 goes on and sends; run 2 then counts 1
//   and goes to box-b: zero sends to box-a.
// - run 1 PAUSED INSIDE ITS PROBE of box-a: its ticket is already counted by another process, and
//   run 2 makes zero sends to box-a.
// - KILLED before its ticket (holding the short lock) or after it (in transport): the place returns,
//   and the next run sends to box-a (CONTROL: base-green, nothing is limited there).
// - N=2: two runs overlap in transport on box-a (both send: no double count; CONTROL); a third goes
//   to box-b while both run; once one ends, a fourth sends to box-a.
// - ONE CLEANUP SCOPE: the probe of box-a gets no answer and the run goes to box-b: while box-b's
//   transport runs, another process counts 0 live tickets for box-a; the same after a transportFor
//   throw and after a Ctrl-C in the probe (CONTROLS on base: there the ticket comes after the probe).
// - THE STAMPS: run C waits on the short lock (held by the cell) across run A's release; C's sentAt
//   is not before A's leftAt (a half-open [sentAt, leftAt) audit passes), and both carry the facts.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { tryKernelLock } from '../src/queue/kernel-lock.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'
import { countElsewhere, intact, killRunners, limitFiles, machineTarget, runner, sleep, until, type RunnerSpec } from './support/limits.js'

afterEach(killRunners)
afterAll(cleanupFixtures)

let files: { one: string; two: string }
beforeAll(() => {
  files = {
    one: limitFiles([machineTarget('box-a'), machineTarget('box-b')], { maxInFlight: { 'box-a': 1 } }).targetsFile,
    two: limitFiles([machineTarget('box-a'), machineTarget('box-b')], { maxInFlight: { 'box-a': 2 } }).targetsFile,
  }
})

let seq = 0
function spec(queueDir: string, targetsFile: string, o: Partial<RunnerSpec> = {}): RunnerSpec {
  const run = `r${++seq}`
  const result = join(tempDir(), 'result.tar')
  writeFileSync(result, intact(run))
  return { targetsFile, queueDir, run, targets: ['box-a', 'box-b'], result, into: tempDir(), ...o }
}
const hold = { 'box-a': { run: 'hold' as const }, 'box-b': { run: 'hold' as const } }
const sentTo = (lines: string[]) => lines.filter((l) => l.startsWith('run ')).map((l) => l.slice(4))

describe('the race at dispatch (N=1)', () => {
  it('run 2 waits on the short lock while run 1 is between its count and its ticket, then counts 1: zero sends to box-a', async () => {
    const q = tempDir()
    const r1 = runner(spec(q, files.one, { parts: hold, pauseAfterCount: ['box-a'] }))
    await until(r1, ['counted box-a', 'run box-a'])
    const r2 = runner(spec(q, files.one, { parts: hold }))
    const first = await until(r2, ['lock-busy box-a', 'run box-a', 'run box-b'])
    r1.tell('resume')
    await until(r1, ['run box-a'])
    await until(r2, ['run box-a', 'run box-b'])
    expect(sentTo(r2.lines()), r2.lines().join('\n')).toEqual(['box-b'])
    expect(first, 'run 2 reached the short lock while run 1 held it').toBe('lock-busy box-a')
    expect(r2.lines().some((l) => /target "box-a" is full \(1 of 1/.test(l))).toBe(true)
    expect(r2.lines().filter((l) => /the lock of its limit cannot be taken/.test(l)), 'run 2 waited on the lock, never past its bound').toEqual([])
    r1.tell('finish')
    r2.tell('finish')
    expect(await r1.done()).toMatchObject({ kind: 'merged', target: 'box-a', limit: { maxInFlight: 1, inFlightAtSend: 0 } })
    expect(await r2.done()).toMatchObject({ kind: 'merged', target: 'box-b' })
  })

  it('run 1 paused inside its probe of box-a: its ticket is already counted, and run 2 makes zero sends to box-a', async () => {
    const q = tempDir()
    const r1 = runner(spec(q, files.one, { parts: { 'box-a': { probe: 'pause', run: 'hold' } } }))
    await until(r1, ['in-probe box-a', 'run box-a'])
    expect(await countElsewhere(q, 'box-a')).toEqual({ live: 1, unreadable: 0 })
    const r2 = runner(spec(q, files.one, { parts: hold }))
    await until(r2, ['probe box-a', 'run box-b'])
    expect(r2.lines().filter((l) => l.endsWith(' box-a') && !l.startsWith('out ')), r2.lines().join('\n')).toEqual([])
    r1.tell('resume')
    r1.tell('finish')
    r2.tell('finish')
    expect(await r1.done()).toMatchObject({ kind: 'merged', target: 'box-a' })
  })
})

describe('a killed run gives its place back', () => {
  it('CONTROL: killed between its count and its ticket (holding the short lock): the next run sends to box-a', async () => {
    const q = tempDir()
    const r1 = runner(spec(q, files.one, { parts: hold, pauseAfterCount: ['box-a'] }))
    await until(r1, ['counted box-a', 'run box-a'])
    r1.child.kill('SIGKILL')
    await r1.exited
    const r2 = runner(spec(q, files.one))
    expect(await r2.done()).toMatchObject({ kind: 'merged', target: 'box-a' })
  })
  it('CONTROL: killed in transport (its ticket held): the next run sends to box-a', async () => {
    const q = tempDir()
    const r1 = runner(spec(q, files.one, { parts: hold }))
    await until(r1, ['run box-a'])
    r1.child.kill('SIGKILL')
    await r1.exited
    const r2 = runner(spec(q, files.one))
    expect(await r2.done()).toMatchObject({ kind: 'merged', target: 'box-a' })
  })
})

describe('N=2', () => {
  it('two runs overlap on box-a; a third goes to box-b while both run; once one ends, a fourth sends to box-a', async () => {
    const q = tempDir()
    const r1 = runner(spec(q, files.two, { parts: hold }))
    await until(r1, ['run box-a', 'run box-b'])
    const r2 = runner(spec(q, files.two, { parts: hold }))
    await until(r2, ['run box-a', 'run box-b'])
    expect([sentTo(r1.lines()), sentTo(r2.lines())], 'CONTROL: both send (no double count)').toEqual([['box-a'], ['box-a']])
    const r3 = runner(spec(q, files.two))
    expect(await r3.done(), r3.lines().join('\n')).toMatchObject({ kind: 'merged', target: 'box-b' })
    r1.tell('finish')
    expect(await r1.done()).toMatchObject({ kind: 'merged', target: 'box-a', limit: { maxInFlight: 2, inFlightAtSend: 0 } })
    const r4 = runner(spec(q, files.two))
    expect(await r4.done()).toMatchObject({ kind: 'merged', target: 'box-a', limit: { inFlightAtSend: 1 } })
    r2.tell('finish')
    expect(await r2.done()).toMatchObject({ limit: { inFlightAtSend: 1 } })
  })
})

describe('one cleanup scope: the place goes back on every exit of the attempt', () => {
  it('the probe of box-a gets no answer: while box-b runs, another process counts 0 live tickets for box-a', async () => {
    const q = tempDir()
    const r1 = runner(spec(q, files.one, { answerMs: 300, parts: { 'box-a': { probe: 'silent' }, 'box-b': { run: 'hold' } } }))
    await until(r1, ['run box-b'])
    expect(await countElsewhere(q, 'box-a')).toEqual({ live: 0, unreadable: 0 })
    r1.tell('finish')
    expect(await r1.done()).toMatchObject({ kind: 'merged', target: 'box-b' })
  })
  it('a transportFor that throws: the run fails, and another process counts 0 live tickets for box-a while it lives', async () => {
    const q = tempDir()
    const r1 = runner(spec(q, files.one, { targets: ['box-a'], parts: { 'box-a': { transportFor: 'throw' } } }))
    expect(await r1.done()).toMatchObject({ kind: 'threw' })
    expect(await countElsewhere(q, 'box-a')).toEqual({ live: 0, unreadable: 0 })
  })
  it('a Ctrl-C in the probe: the run is stopped, and another process counts 0 live tickets for box-a while it lives', async () => {
    const q = tempDir()
    const r1 = runner(spec(q, files.one, { targets: ['box-a'], parts: { 'box-a': { probe: 'pause' } } }))
    await until(r1, ['in-probe box-a'])
    r1.tell('abort')
    r1.tell('resume')
    expect(await r1.done()).toMatchObject({ kind: 'stopped' })
    expect(await countElsewhere(q, 'box-a')).toEqual({ live: 0, unreadable: 0 })
  })
})

describe('the stamps', () => {
  it('run C waits on the short lock across run A\'s release: C\'s sentAt is not before A\'s leftAt', async () => {
    const q = tempDir()
    const a = runner(spec(q, files.one, { targets: ['box-a'], parts: hold }))
    await until(a, ['run box-a'])
    const lock = tryKernelLock(join(q, 'remote', 'max.box-a.lock'), { create: true })
    expect(lock.kind).toBe('held')
    const c = runner(spec(q, files.one, { targets: ['box-a'] }))
    try {
      expect(await until(c, ['lock-busy box-a', 'run box-a'])).toBe('lock-busy box-a')
      a.tell('finish')
      await a.done()
      await sleep(50)
    } finally {
      if (lock.kind === 'held') lock.release()
    }
    const A = (await a.done()).limit!
    const C = (await c.done()).limit!
    expect(c.lines().filter((l) => /the lock of its limit cannot be taken/.test(l)), 'C waited on the lock, never past its bound').toEqual([])
    expect(C, `C sent to box-a: ${c.lines().join('\n')}`).toBeDefined()
    expect(A).toMatchObject({ maxInFlight: 1, inFlightAtSend: 0 })
    expect(C).toMatchObject({ maxInFlight: 1, inFlightAtSend: 0 })
    // the half-open audit: [sentAt, leftAt) of the two do not overlap
    expect(C.sentAt!).toBeGreaterThanOrEqual(A.leftAt!)
  })
})
