// Pins THE WAIT ON THE TARGET (`waitMs`, the journal's `targetWaitS`) at function level (remoteRun),
// with an injected clock and a fake transport that moves it: the wait runs from the hand-off to the
// transport until the target's `started` line, exactly — not from the run's start (the probe takes
// time first), not to the run's end (the tests take time after). The same on a `merged` and on a
// `red` outcome. CONTROL: a target that never prints `started` gives no wait. The time taken to make
// the in-flight file (queue/inflight.ts, imported at the point of use) is before the hand-off, so
// not in the wait.
// THE RUN ON THE TARGET (`runMs`, the row's `dvitest.targetRunS`, step 4): from the `started` line to
// the target's `ended` line, both stamped here with a MONOTONIC clock (`mono`):
// - W1 started at +5 s and ended at +65 s on `mono`: 60000 on `merged` and on `red`;
// - W2 an `ended` line before `started` is not counted; W3 two `ended` lines: the last wins;
// - W4 CONTROL no `ended` line: no runMs;
// - W6 the wall clock steps back an hour between the two lines while `mono` goes on: still 60000;
// - W7 a `mono` that answers less at `ended`: no runMs.
import { afterAll, describe, expect, it } from 'vitest'
import { remoteRun, StderrMarks, type RemoteDeps, type RemoteInput } from '../src/remote/run.js'
import type { Target, Transport, TransportRun } from '../src/remote/types.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'
import { BLOB, NO_MODULES, tarOf } from './support/tar.js'

afterAll(cleanupFixtures)

const VERSION = '5.1.2'
const A: Target = { name: 'a', transport: 'rtest', host: 'h-a' }
const PROBE_MS = 1_000
const WAIT_MS = 2_500
const TESTS_MS = 4_000

/** A transport that moves the clock: the probe, then the wait before `started`, then the tests. */
function timed(clock: { t: number }, part: 'ok' | 'die-after-start' | 'no-start'): Transport {
  return {
    name: 'fake',
    async probe() {
      clock.t += PROBE_MS
    },
    async run(r: TransportRun) {
      clock.t += WAIT_MS
      if (part === 'no-start') return { code: 1, stdout: Buffer.alloc(0) }
      r.onStderr(Buffer.from(`dvitest: started ${r.run}\n`))
      clock.t += TESTS_MS
      if (part === 'die-after-start') return { code: 255, stdout: Buffer.alloc(0) }
      const blob = JSON.stringify([['1', '2', '3', null, 1, '4'], VERSION, [], [], {}])
      return { code: 0, stdout: tarOf({ [BLOB]: blob, rc: '0\n', top: '/target/top', modules: NO_MODULES }) }
    },
  }
}

const input = (): RemoteInput => ({
  opts: { targets: [A], health: { answerMs: 60_000, parkMs: 60_000 } },
  targets: [A],
  top: '/local/top',
  cwd: '/local/top',
  run: 'r1',
  script: () => 'true',
  expected: [],
  history: null,
  gitDir: () => '/g',
  localVersion: VERSION,
  into: tempDir(),
  send: { dir: '/local/stage', files: [] },
})

const deps = (clock: { t: number }, tr: Transport): RemoteDeps => ({
  out: () => {},
  stderr: () => {},
  transportFor: () => tr,
  isParked: () => false,
  park: () => {},
  now: () => clock.t,
  signal: new AbortController().signal,
  ask: async () => ({ fields: {} }),
})

describe('the wait on the target', () => {
  it('merged: waitMs is the time from the hand-off to the `started` line, exactly', async () => {
    const clock = { t: 10_000 }
    const r = await remoteRun(input(), deps(clock, timed(clock, 'ok')))
    expect(r).toMatchObject({ kind: 'merged', target: 'a', waitMs: WAIT_MS, ms: PROBE_MS + WAIT_MS + TESTS_MS })
  })
  it('red: the same wait', async () => {
    const clock = { t: 10_000 }
    const r = await remoteRun(input(), deps(clock, timed(clock, 'die-after-start')))
    expect(r).toMatchObject({ kind: 'red', target: 'a', waitMs: WAIT_MS })
  })
  it('the time to make the in-flight file is not in the wait', async () => {
    const clock = { t: 10_000 }
    const LOAD_MS = 700
    const d: RemoteDeps = {
      ...deps(clock, timed(clock, 'ok')),
      inFlight: async () => {
        clock.t += LOAD_MS
        return null
      },
    }
    const r = await remoteRun({ ...input(), queueDir: '/queue' }, d)
    expect(r).toMatchObject({ kind: 'merged', target: 'a', waitMs: WAIT_MS, ms: PROBE_MS + LOAD_MS + WAIT_MS + TESTS_MS })
  })
  it('CONTROL: no `started` line -> no wait', async () => {
    const clock = { t: 10_000 }
    const r = await remoteRun(input(), deps(clock, timed(clock, 'no-start')))
    expect(r.kind).toBe('local')
    expect((r as { waitMs?: number }).waitMs).toBeUndefined()
  })
})

/** A transport that writes `lines` on stderr, each after `mono` moved by its step (and the wall
 *  clock by `wall`), then returns a whole result, or code 255 (red after the start). */
function marked(mono: { t: number }, clock: { t: number }, lines: [string, number, number?][], end: 'ok' | 'red' = 'ok'): Transport {
  return {
    name: 'fake',
    async probe() {},
    async run(r: TransportRun) {
      for (const [line, step, wall] of lines) {
        mono.t += step
        clock.t += wall ?? step
        r.onStderr(Buffer.from(`dvitest: ${line} ${r.run}\n`))
      }
      if (end === 'red') return { code: 255, stdout: Buffer.alloc(0) }
      const blob = JSON.stringify([['1', '2', '3', null, 1, '4'], VERSION, [], [], {}])
      return { code: 0, stdout: tarOf({ [BLOB]: blob, rc: '0\n', top: '/target/top', modules: NO_MODULES }) }
    },
  }
}

const monoDeps = (mono: { t: number }, clock: { t: number }, tr: Transport): RemoteDeps => ({ ...deps(clock, tr), mono: () => mono.t })
const runMsOf = (r: unknown) => (r as { runMs?: number }).runMs

describe('the run on the target (runMs)', () => {
  it('W1: started at +5 s, ended at +65 s: runMs 60000 on merged, and on red', async () => {
    for (const end of ['ok', 'red'] as const) {
      const mono = { t: 0 }
      const clock = { t: 10_000 }
      const r = await remoteRun(input(), monoDeps(mono, clock, marked(mono, clock, [['started', 5_000], ['ended', 60_000]], end)))
      expect(r.kind).toBe(end === 'ok' ? 'merged' : 'red')
      expect(runMsOf(r), end).toBe(60_000)
    }
  })

  it('W2: an ended line before started is not counted', async () => {
    const mono = { t: 0 }
    const clock = { t: 10_000 }
    const r = await remoteRun(input(), monoDeps(mono, clock, marked(mono, clock, [['ended', 1_000], ['started', 5_000]])))
    expect(r.kind).toBe('merged')
    expect(runMsOf(r)).toBeUndefined()
  })

  it('W2: the marks count an ended line only after started; CONTROL after it, each one', () => {
    const at: string[] = []
    const m = new StderrMarks('dvitest: started r1', 'dvitest: failed r1', () => at.push('started'), { endedLine: 'dvitest: ended r1', onEnded: () => at.push('ended') })
    m.push('dvitest: ended r1\n')
    expect(m.ended).toBe(false)
    m.push('dvitest: started r1\ndvitest: ended r1\ndvitest: ended r1\n')
    expect(at).toEqual(['started', 'ended', 'ended'])
    expect(m.ended).toBe(true)
  })

  it('W3: two ended lines: the last wins', async () => {
    const mono = { t: 0 }
    const clock = { t: 10_000 }
    const r = await remoteRun(input(), monoDeps(mono, clock, marked(mono, clock, [['started', 5_000], ['ended', 20_000], ['ended', 40_000]])))
    expect(runMsOf(r)).toBe(60_000)
  })

  it('W4 CONTROL: no ended line: no runMs', async () => {
    const mono = { t: 0 }
    const clock = { t: 10_000 }
    const r = await remoteRun(input(), monoDeps(mono, clock, marked(mono, clock, [['started', 5_000]])))
    expect(r.kind).toBe('merged')
    expect(runMsOf(r)).toBeUndefined()
  })

  it('W6: the wall clock steps back an hour between the lines, mono goes on 60 s: runMs 60000', async () => {
    const mono = { t: 0 }
    const clock = { t: 10_000_000 }
    const r = await remoteRun(input(), monoDeps(mono, clock, marked(mono, clock, [['started', 5_000], ['ended', 60_000, -3_600_000]])))
    expect(r.kind).toBe('merged')
    expect(runMsOf(r)).toBe(60_000)
  })

  it('W7: a mono clock that answers less at ended: no runMs', async () => {
    const mono = { t: 100_000 }
    const clock = { t: 10_000 }
    const r = await remoteRun(input(), monoDeps(mono, clock, marked(mono, clock, [['started', 5_000], ['ended', -60_000, 60_000]])))
    expect(r.kind).toBe('merged')
    expect(runMsOf(r)).toBeUndefined()
  })
})
