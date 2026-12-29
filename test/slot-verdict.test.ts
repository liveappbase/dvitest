// Pins THE SLOT'S VERDICTS on this machine (remoteRun), from the marks a slot target's result folder
// carries (script.ts):
// - `slot-over-time` (the lease bound stopped the run) with no whole report -> "not run: held a slot
//   past N min" (N: leaseMaxMin, default 90), and the run is admitted ONCE more (the same targets, in
//   order); not run twice -> no target ran it (it runs here, or a neverLocal run fails). CONTROL: a
//   run under the bound (no mark) -> its real verdict.
// - a whole report that came back with a failure before the stop -> RED, whatever the mark; a whole
//   report with the mark -> merged, its own verdict.
// - `slot-oom` (the scope was killed for its memory) -> RED with one line naming the evidence (the
//   scope's result, oom-kill) and the slot's memory. CONTROL: no mark -> merged.
// - MARKS BEFORE THE START (the install): the lease bound -> exactly one re-admission; the memory
//   kill -> RED. CONTROL: not ready with no mark -> the run moves on. A failure the run reported
//   (`dvitest: failed <run>`, said once by the target role) before the bound -> RED, not re-admitted.
// - EVERY ATTEMPT ON A SLOT TARGET (the first, a fallback, the re-admission) reads its state first
//   (`admit`): busy -> no run there, one line; CONTROL free -> sent; a target with no slot: never
//   asked. A Ctrl-C while that read is out stops the run at once, nothing sent.
// - A BROKER OUT OF CAPACITY IS A FULL TARGET (`rewait`): every slot target with no free slot or CI
//   jobs waiting at its state read, or a claim answered `busy full|ci-waiting|held|starting` ->
//   `full`, and the last line says "no target is left to try". CONTROLS, from askSlot's real answers
//   and the script's claim line: one off, silent, unreadable, cannot-ask or stopped read, a claim
//   answered `busy off|draining|no-scope|no-limits|unknown` or a word not known, or a claim the
//   broker did not answer -> not full, "running here".
// - THE TARGET ROLE says `dvitest: failed <run>` for a failed test case, module or suite (its reporter
//   hooks; in a real run, a file whose import fails); CONTROL: a passed one, or a green run: nothing.
// - `slot-unstopped` (the target could not show the run's scope empty): one line, the target parked
//   on this machine, the verdict is the tests' own; on a not-ready run it parks too and the run moves
//   on. CONTROL: no mark -> not parked.
// - A REFUSED RESULT TAR supplies no mark (RED for the refusal, never for memory; no re-admission).
//   A lost connection (255) or a transport timeout (124) is never re-admitted, after the start RED
//   (255 parks the target), before it the run moves on. CONTROL: a plain over-time (137) is.
// - ROUND 4: a result whose INNER run tar is refused gives no mark either (memory, over-time, an
//   unstopped scope): RED for the refusal, not re-admitted, not parked. CONTROL: a good inner tar
//   with the memory mark -> RED for memory.
// - ROUND 5: a tar (the script's own, or the run's inside it) that ends with only ONE zero block is
//   refused: RED for the refusal, no memory verdict, not parked.
import { afterAll, describe, expect, it } from 'vitest'
import { sayFailed, targetSayers } from '../src/plugin.js'
import { BROKER_SAYS } from '../src/remote/health.js'
import { BROKER_SILENT, remoteRun, type RemoteDeps, type RemoteInput, type SlotRead } from '../src/remote/run.js'
import { busyIsCapacity, slotAnswer } from '../src/remote/slot.js'
import type { Target, Transport, TransportRun } from '../src/remote/types.js'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanupFixtures, tempDir } from './support/fixture.js'
import { freshRemote, runRemote } from './support/remote.js'
import { BLOB, NO_MODULES, rawTar, tarOf } from './support/tar.js'

afterAll(cleanupFixtures)

const VERSION = '5.1.2'
const goodBlob = () => JSON.stringify([['1', '2', '3', null, 1, '4'], VERSION, [], [], {}])
const SLOT = { socket: '/run/example/broker.sock', cpus: 8, memoryMiB: 12288 }
const BOX: Target = { name: 'box', transport: 'ssh', host: 'example-host', slot: SLOT }
const OTHER: Target = { name: 'other', transport: 'ssh', host: 'example-host-2' }

const whole = (rc: string, marks: Record<string, string> = {}) => tarOf({ [BLOB]: goodBlob(), rc, top: '/target/top', modules: NO_MODULES, ...marks })
/** A tar of `files` with `extra` entry last (written by hand: a shape no tar program writes). */
const rawTarOf = (files: Record<string, string>, extra: { name: string; body: string }) => rawTar([...Object.entries(files).map(([name, body]) => ({ name, body })), extra])
const stopped = (marks: Record<string, string>) => tarOf({ rc: '137\n', top: '/target/top', ...marks })

/** A transport that answers each run with the next result (the last repeats). A result with
 *  `before` ends before vitest started (the install): no `started` line; `said` is more stderr. */
function fake(results: { code: number; stdout: Buffer; before?: boolean; said?: string }[], log: string[]): Transport {
  let k = 0
  return {
    name: 'fake',
    async probe() {},
    async run(r: TransportRun) {
      log.push(`run ${r.target.name}`)
      const res = results[Math.min(k++, results.length - 1)]!
      if (res.before !== true) r.onStderr(Buffer.from(`dvitest: started ${r.run}\n`))
      if (res.said !== undefined) r.onStderr(Buffer.from(res.said))
      return { code: res.code, stdout: res.stdout }
    },
  }
}

function input(targets: Target[], extra: Partial<RemoteInput['opts']> = {}): RemoteInput {
  return {
    opts: { targets, health: { answerMs: 100, parkMs: 60_000 }, ...extra },
    targets,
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
  }
}

function deps(t: Transport, lines: string[], asked: string[] = [], admit?: RemoteDeps['admit']): RemoteDeps {
  return {
    ...(admit === undefined ? {} : { admit }),
    out: (l) => lines.push(l),
    stderr: () => {},
    transportFor: () => t,
    isParked: () => false,
    park: () => {},
    now: () => 1000,
    signal: new AbortController().signal,
    ask: async (x) => (asked.push(x.name), { fields: {} }),
  }
}

describe('slot-over-time: not run, admitted once more', () => {
  it('stopped at the bound, then a whole green run: merged on the second admission, one line', async () => {
    const log: string[] = []
    const lines: string[] = []
    const r = await remoteRun(input([BOX]), deps(fake([{ code: 137, stdout: stopped({ 'slot-over-time': '90\n' }) }, { code: 0, stdout: whole('0\n') }], log), lines))
    expect(r).toMatchObject({ kind: 'merged', target: 'box', rc: 0 })
    expect(log).toEqual(['run box', 'run box'])
    expect(lines).toContain('dvitest: target "box": not run: held a slot past 90 min — admitted once more')
  })
  it('not run twice: no target ran it (it runs here, or a neverLocal run fails)', async () => {
    const log: string[] = []
    const lines: string[] = []
    const r = await remoteRun(input([BOX], { leaseMaxMin: 45 }), deps(fake([{ code: 137, stdout: stopped({ 'slot-over-time': '45\n' }) }], log), lines))
    expect(r).toEqual({ kind: 'local', reason: 'target "box": not run: held a slot past 45 min' })
    expect(log).toEqual(['run box', 'run box'])
  })
  it('the second admission takes the targets in order again, and the policy is asked once per target', async () => {
    const log: string[] = []
    const asked: string[] = []
    const r = await remoteRun(input([BOX, OTHER]), deps(fake([{ code: 137, stdout: stopped({ 'slot-over-time': '90\n' }) }, { code: 0, stdout: whole('0\n') }], log), [], asked))
    expect(r).toMatchObject({ kind: 'merged', target: 'box' })
    expect(asked).toEqual(['box'])
  })
  it('CONTROL: a run under the bound (no mark), stopped: RED as before, never admitted again', async () => {
    const log: string[] = []
    const r = await remoteRun(input([BOX]), deps(fake([{ code: 137, stdout: stopped({}) }], log), []))
    expect(r).toMatchObject({ kind: 'red', target: 'box', why: 'no test report came back' })
    expect(log).toEqual(['run box'])
  })
  it('a failure that came back before the stop: RED (merged with its failing exit code), never admitted again', async () => {
    const log: string[] = []
    const r = await remoteRun(input([BOX]), deps(fake([{ code: 1, stdout: whole('1\n', { 'slot-over-time': '90\n' }) }], log), []))
    expect(r).toMatchObject({ kind: 'merged', target: 'box', rc: 1 })
    expect(log).toEqual(['run box'])
  })
})

describe('slot-oom: RED, naming the slot memory', () => {
  it('the scope was killed for its memory: RED with one line', async () => {
    const r = await remoteRun(input([BOX]), deps(fake([{ code: 137, stdout: stopped({ 'slot-oom': '12288\n' }) }], []), []))
    expect(r).toMatchObject({ kind: 'red', target: 'box', why: "the run was killed for memory (the scope's result is oom-kill; its limit was 12288 MiB)" })
  })
  it('a whole report with the mark: RED too (the kill is the verdict)', async () => {
    const r = await remoteRun(input([BOX]), deps(fake([{ code: 0, stdout: whole('0\n', { 'slot-oom': '12288\n' }) }], []), []))
    expect(r).toMatchObject({ kind: 'red', why: "the run was killed for memory (the scope's result is oom-kill; its limit was 12288 MiB)" })
  })
  it('CONTROL: no mark: merged', async () => {
    expect(await remoteRun(input([BOX]), deps(fake([{ code: 0, stdout: whole('0\n') }], []), []))).toMatchObject({ kind: 'merged', rc: 0 })
  })
})

describe('marks of a run stopped before vitest started (in the install)', () => {
  it('the lease bound in the install: not run, admitted exactly once more', async () => {
    const log: string[] = []
    const lines: string[] = []
    const r = await remoteRun(input([BOX]), deps(fake([{ code: 137, stdout: stopped({ 'slot-over-time': '90\n' }), before: true }, { code: 0, stdout: whole('0\n') }], log), lines))
    expect(r).toMatchObject({ kind: 'merged', target: 'box' })
    expect(log).toEqual(['run box', 'run box'])
    expect(lines.filter((l) => l.includes('admitted once more'))).toHaveLength(1)
  })
  it('the lease bound in the install, twice: no target ran it', async () => {
    const log: string[] = []
    const r = await remoteRun(input([BOX]), deps(fake([{ code: 137, stdout: stopped({ 'slot-over-time': '90\n' }), before: true }], log), []))
    expect(r).toEqual({ kind: 'local', reason: 'target "box": not run: held a slot past 90 min' })
    expect(log).toEqual(['run box', 'run box'])
  })
  it('killed for memory in the install: RED with the line', async () => {
    const r = await remoteRun(input([BOX, OTHER]), deps(fake([{ code: 137, stdout: stopped({ 'slot-oom': '12288\n' }), before: true }], []), []))
    expect(r).toMatchObject({ kind: 'red', target: 'box', why: "the run was killed for memory (the scope's result is oom-kill; its limit was 12288 MiB)" })
  })
  it('CONTROL: not ready before the start, no mark: the run moves on', async () => {
    const log: string[] = []
    const r = await remoteRun(input([BOX, OTHER]), deps(fake([{ code: 125, stdout: Buffer.alloc(0), before: true }, { code: 0, stdout: whole('0\n') }], log), []))
    expect(r).toMatchObject({ kind: 'merged', target: 'other' })
  })
  it('a failure the run reported before the bound stopped it: RED, never admitted again, even with no blob', async () => {
    const log: string[] = []
    const r = await remoteRun(input([BOX]), deps(fake([{ code: 137, stdout: stopped({ 'slot-over-time': '90\n' }), said: 'dvitest: failed r1\n' }], log), []))
    expect(r).toMatchObject({ kind: 'red', target: 'box' })
    expect((r as { why: string }).why).toMatch(/a test failed before the run held a slot past 90 min/)
    expect(log).toEqual(['run box'])
  })
})

describe('every attempt on a slot target reads its state first', () => {
  const NOTREADY = { code: 125, stdout: Buffer.alloc(0), before: true }
  it('a fallback to a slot target whose broker has waiters: no run there', async () => {
    const log: string[] = []
    const lines: string[] = []
    const seen: string[] = []
    const r = await remoteRun(input([OTHER, BOX]), deps(fake([NOTREADY], log), lines, [], async (t) => (seen.push(t.name), { state: 'busy' as const, why: '1 CI job waits for a slot', word: 'ci-waiting' })))
    expect(log).toEqual(['run other'])
    expect(seen).toEqual(['box'])
    expect(lines).toContain('dvitest: target "box" has no free slot (1 CI job waits for a slot) — running here')
    expect(r).toMatchObject({ kind: 'local' })
  })
  it('CONTROL: the fallback slot target is free: sent', async () => {
    const log: string[] = []
    const r = await remoteRun(input([OTHER, BOX]), deps(fake([NOTREADY, { code: 0, stdout: whole('0\n') }], log), [], [], async () => null))
    expect(log).toEqual(['run other', 'run box'])
    expect(r).toMatchObject({ kind: 'merged', target: 'box' })
  })
  it('the re-admission after the lease bound reads the state again: waiters -> no second run', async () => {
    const log: string[] = []
    let n = 0
    const r = await remoteRun(input([BOX]), deps(fake([{ code: 137, stdout: stopped({ 'slot-over-time': '90\n' }) }], log), [], [], async () => (n++ === 0 ? null : { state: 'busy' as const, why: '2 CI jobs wait for a slot', word: 'ci-waiting' })))
    expect(n).toBe(2)
    expect(log).toEqual(['run box'])
    expect(r).toMatchObject({ kind: 'local' })
  })
  it('the first attempt reads it too; a target with no slot is never asked', async () => {
    const seen: string[] = []
    await remoteRun(input([OTHER]), deps(fake([{ code: 0, stdout: whole('0\n') }], []), [], [], async (t) => (seen.push(t.name), null)))
    expect(seen).toEqual([])
    await remoteRun(input([BOX]), deps(fake([{ code: 0, stdout: whole('0\n') }], []), [], [], async (t) => (seen.push(t.name), null)))
    expect(seen).toEqual(['box'])
  })
})

describe('the target role says a failed test once', () => {
  it('a failed test case: `dvitest: failed <run>` on stderr, once', () => {
    const out: string[] = []
    const env = { DVITEST_ROLE: 'target', DVITEST_RUN: 'r9' }
    const g = {}
    sayFailed('failed', env, (l) => out.push(l), g)
    sayFailed('failed', env, (l) => out.push(l), g)
    expect(out).toEqual(['dvitest: failed r9\n'])
  })
  it('CONTROL: a passed or skipped case, or a run not in the target role: nothing', () => {
    const out: string[] = []
    sayFailed('passed', { DVITEST_ROLE: 'target', DVITEST_RUN: 'r9' }, (l) => out.push(l), {})
    sayFailed('skipped', { DVITEST_ROLE: 'target', DVITEST_RUN: 'r9' }, (l) => out.push(l), {})
    sayFailed('failed', { DVITEST_RUN: 'r9' }, (l) => out.push(l), {})
    expect(out).toEqual([])
  })
})

describe('a slot target whose broker is out of CAPACITY at the send counts as full, so the run may wait again', () => {
  const BOX2: Target = { name: 'box2', transport: 'ssh', host: 'example-host-3', slot: SLOT }
  // THE REAL ANSWERS: each read below is what askSlot gives for a real broker line (slot.ts
  // slotAnswer), for a transport that cannot ask, and for a read stopped by us
  const read = (line: string | null): SlotRead | null => {
    const a = slotAnswer(line)
    return a.state === 'free' ? null : a
  }
  const FULL = read('in_use=2 waiters=0 dvitest_in_use=0 limit=2')
  const WAITERS = read('in_use=1 waiters=1 dvitest_in_use=0 limit=2')
  const OFF = read('off')
  const SILENT = read(null)
  const UNREADABLE = read('no such answer')
  const CANNOT: SlotRead = { state: 'cannot-ask', why: 'its transport (fake) cannot ask a slot broker' }
  const STOPPED: SlotRead = { state: 'stopped', why: `${BROKER_SILENT} (stopped)` }
  const byTarget = (m: Record<string, SlotRead | null>) => async (t: Target) => m[t.name] ?? null
  const rewaitDeps = (t: Transport, lines: string[], admit: RemoteDeps['admit']): RemoteDeps => ({ ...deps(t, lines, [], admit), rewait: true })
  // the claim's answer as the script prints it (script.ts: `notready "${BROKER_SAYS} $a"`)
  const claimSays = (answer: string) => ({ code: 125, stdout: Buffer.alloc(0), before: true, said: `dvitest: target not ready: ${BROKER_SAYS} ${answer}\n` })
  it('every slot in use at one, CI jobs waiting at the other: full, and the last line says no target is left to try', async () => {
    const log: string[] = []
    const lines: string[] = []
    const r = await remoteRun(input([BOX, BOX2]), rewaitDeps(fake([{ code: 0, stdout: whole('0\n') }], log), lines, byTarget({ box: FULL, box2: WAITERS })))
    expect(log).toEqual([])
    expect(r).toEqual({ kind: 'local', reason: 'no target could start the run', full: true })
    expect(lines).toContain('dvitest: target "box2" has no free slot (1 CI job waits for a slot) — no target is left to try')
  })
  for (const [name, other] of [
    ['off (its slots are switched off: they do not free)', OFF],
    ['silent', SILENT],
    ['unreadable', UNREADABLE],
    ['cannot-ask', CANNOT],
    ['stopped', STOPPED],
  ] as const) {
    it(`CONTROL: one in use, one ${name}: not full, the last line says running here`, async () => {
      const lines: string[] = []
      const r = await remoteRun(input([BOX, BOX2]), rewaitDeps(fake([{ code: 0, stdout: whole('0\n') }], []), lines, byTarget({ box: FULL, box2: other })))
      expect(r).toEqual({ kind: 'local', reason: 'no target could start the run' })
      expect(lines.at(-1)).toMatch(/^dvitest: target "box2" has no free slot \(.*\) — running here$/)
    })
  }
  for (const word of ['full', 'ci-waiting', 'held', 'starting']) {
    it(`one in use at the state read, the other answers the claim \`busy ${word}\`: full`, async () => {
      const log: string[] = []
      const lines: string[] = []
      const r = await remoteRun(input([BOX, BOX2]), rewaitDeps(fake([claimSays(`busy ${word}`)], log), lines, byTarget({ box: FULL, box2: null })))
      expect(log).toEqual(['run box2'])
      expect(r).toEqual({ kind: 'local', reason: 'no target could start the run', full: true })
      expect(lines.at(-1)).toMatch(/— no target is left to try$/)
    })
  }
  for (const word of ['off', 'draining', 'no-scope', 'no-limits', 'unknown', 'some-future-word']) {
    it(`CONTROL: the claim answers \`busy ${word}\` (no slot frees for it by waiting): not full, running here`, async () => {
      const lines: string[] = []
      const r = await remoteRun(input([BOX, BOX2]), rewaitDeps(fake([claimSays(`busy ${word}`)], []), lines, byTarget({ box: FULL, box2: null })))
      expect(r).toEqual({ kind: 'local', reason: 'no target could start the run' })
      expect(lines.at(-1)).toMatch(/— running here$/)
    })
  }
  it('a claim answered `busy full` reports that target as out of capacity (slotFull); CONTROL `busy no-limits`: not reported', async () => {
    for (const [word, want] of [
      ['full', ['box2']],
      ['no-limits', []],
    ] as const) {
      const seen: string[] = []
      const d = { ...rewaitDeps(fake([claimSays(`busy ${word}`)], []), [], byTarget({ box: null, box2: null })), slotFull: (n: string) => void seen.push(n) }
      await remoteRun(input([BOX2]), d)
      expect(seen, word).toEqual(want)
    }
  })
  it('CONTROL: the claim refused because the broker did not answer: not full', async () => {
    const lines: string[] = []
    const claimSilent = { code: 125, stdout: Buffer.alloc(0), before: true, said: `dvitest: target not ready: ${BROKER_SILENT} (no answer)\n` }
    const r = await remoteRun(input([BOX, BOX2]), rewaitDeps(fake([claimSilent], []), lines, byTarget({ box: FULL, box2: null })))
    expect(r).toEqual({ kind: 'local', reason: 'no target could start the run' })
    expect(lines.at(-1)).toMatch(/— running here$/)
  })
})

describe("the broker's busy words: only capacity frees by waiting", () => {
  it('full, ci-waiting, held and starting are capacity; off, draining, no-scope, no-limits, unknown and a word not known are not', () => {
    expect(['full', 'ci-waiting', 'held', 'starting'].map(busyIsCapacity)).toEqual([true, true, true, true])
    expect(['off', 'draining', 'no-scope', 'no-limits', 'unknown', 'some-future-word', '', 'FULL'].map(busyIsCapacity)).toEqual([false, false, false, false, false, false, false, false])
  })
  it('the state read names its busy word: no free slot is full, waiters are ci-waiting, off is off', () => {
    expect(slotAnswer('in_use=2 waiters=0 dvitest_in_use=0 limit=2')).toMatchObject({ state: 'busy', word: 'full' })
    expect(slotAnswer('in_use=1 waiters=1 dvitest_in_use=0 limit=2')).toMatchObject({ state: 'busy', word: 'ci-waiting' })
    expect(slotAnswer('off')).toMatchObject({ state: 'busy', word: 'off' })
  })
})

describe("the attempt's state read stops with the run", () => {
  it('Ctrl-C while the read is out: the run stops at once, nothing sent', async () => {
    const log: string[] = []
    const ac = new AbortController()
    const d = deps(fake([{ code: 0, stdout: whole('0\n') }], log), [], [], (_t, signal) => new Promise((res) => {
      const tm = setTimeout(() => res(null), 3000)
      signal?.addEventListener('abort', () => (clearTimeout(tm), res(null)))
    }))
    d.signal = ac.signal
    setTimeout(() => ac.abort(), 100)
    const t0 = Date.now()
    const r = await remoteRun(input([BOX]), d)
    expect(Date.now() - t0).toBeLessThan(1500)
    expect(r.kind).toBe('stopped')
    expect(log).toEqual([])
  })
})

describe('the target role says failed for a failed module or suite too', () => {
  const env = { DVITEST_ROLE: 'target', DVITEST_RUN: 'r9' }
  for (const [hook, arg] of [
    ['onTestModuleEnd', { state: () => 'failed' }],
    ['onTestSuiteResult', { state: () => 'failed' }],
    ['onTestCaseResult', { result: () => ({ state: 'failed' }) }],
  ] as const) {
    it(`${hook} of a failed one: \`dvitest: failed <run>\``, () => {
      const out: string[] = []
      const h = targetSayers(env, (l) => out.push(l), {}) as Record<string, (x: unknown) => void>
      h[hook]!(arg)
      expect(out).toEqual(['dvitest: failed r9\n'])
    })
  }
  it('CONTROL: a passed module and suite: nothing', () => {
    const out: string[] = []
    const h = targetSayers(env, (l) => out.push(l), {})
    h.onTestModuleEnd({ state: () => 'passed' } as never)
    h.onTestSuiteResult({ state: () => 'passed' } as never)
    expect(out).toEqual([])
  })
})

describe('the target role, in a real run: a file that fails to import says failed', () => {
  it('an import error (no test case runs): `dvitest: failed <run>` on stderr', async () => {
    const dir = freshRemote()
    writeFileSync(join(dir, 'tests', 'broken.test.mjs'), "import '../nope.mjs'\n")
    const r = await runRemote(dir, { args: ['tests/broken.test.mjs'], env: { DVITEST_ROLE: 'target', DVITEST_RUN: 'r9' } })
    expect(r.code).not.toBe(0)
    expect(r.output).toContain('dvitest: failed r9')
  })
  it('CONTROL: a green file: no such line', async () => {
    const dir = freshRemote()
    const r = await runRemote(dir, { args: ['tests/b.test.mjs'], env: { DVITEST_ROLE: 'target', DVITEST_RUN: 'r9' } })
    expect(r.code, r.output).toBe(0)
    expect(r.output).not.toContain('dvitest: failed')
  })
})

/** deps() with its parks recorded. */
function parking(t: Transport, lines: string[], parks: string[]): RemoteDeps {
  return { ...deps(t, lines), park: (name) => parks.push(name) }
}

describe('round 3, P2-2: a scope that could not be shown empty parks the target; the verdict stays', () => {
  it('a whole green report with `slot-unstopped`: merged, the target parked, one line', async () => {
    const lines: string[] = []
    const parks: string[] = []
    const r = await remoteRun(input([BOX]), parking(fake([{ code: 0, stdout: whole('0\n', { 'slot-unstopped': 'dvt-r1-9.scope\n' }) }], []), lines, parks))
    expect(r).toMatchObject({ kind: 'merged', target: 'box', rc: 0 })
    expect(parks).toEqual(['box'])
    expect(lines).toContain('dvitest: target "box": the run\'s scope dvt-r1-9.scope could not be shown empty — parked for 1 min')
  })
  it('the mark on a run that was not ready: parked too, and the run moves on', async () => {
    const log: string[] = []
    const parks: string[] = []
    const r = await remoteRun(input([BOX, OTHER]), parking(fake([{ code: 125, stdout: tarOf({ 'slot-unstopped': 'dvt-r1-9.scope\n' }), before: true }, { code: 0, stdout: whole('0\n') }], log), [], parks))
    expect(r).toMatchObject({ kind: 'merged', target: 'other' })
    expect(parks).toEqual(['box'])
  })
  it('CONTROL: no mark: not parked', async () => {
    const parks: string[] = []
    await remoteRun(input([BOX]), parking(fake([{ code: 0, stdout: whole('0\n') }], []), [], parks))
    expect(parks).toEqual([])
  })
})

describe('round 3, P2-4: a refused result supplies no mark; a lost transport is not re-admitted', () => {
  const refusedWith = (marks: Record<string, string>) => rawTarOf({ rc: '137\n', top: '/target/top', ...marks }, { name: '../escape', body: 'x' })
  it('a refused result tar with `slot-oom` (started): RED for the refusal, not for memory', async () => {
    const r = await remoteRun(input([BOX]), deps(fake([{ code: 137, stdout: refusedWith({ 'slot-oom': '12288\n' }) }], []), []))
    expect(r).toMatchObject({ kind: 'red', why: expect.stringMatching(/^the result is refused: an entry outside the result folder/) })
  })
  it('a refused result tar with `slot-over-time` (before the start): not re-admitted, the run moves on', async () => {
    const log: string[] = []
    const r = await remoteRun(input([BOX]), deps(fake([{ code: 137, stdout: refusedWith({ 'slot-over-time': '90\n' }), before: true }], log), []))
    expect(log).toEqual(['run box'])
    expect(r).toEqual({ kind: 'local', reason: 'no target could start the run' })
  })
  it('the connection lost (255) with `slot-over-time` after the start: RED, parked, not re-admitted', async () => {
    const log: string[] = []
    const parks: string[] = []
    const r = await remoteRun(input([BOX]), parking(fake([{ code: 255, stdout: stopped({ 'slot-over-time': '90\n' }) }], log), [], parks))
    expect(log).toEqual(['run box'])
    expect(r).toMatchObject({ kind: 'red', why: expect.stringContaining('the connection to the target was lost') })
    expect(parks).toEqual(['box'])
  })
  it('the transport timed out (124) with `slot-over-time` after the start: RED, not re-admitted', async () => {
    const log: string[] = []
    const r = await remoteRun(input([BOX]), deps(fake([{ code: 124, stdout: stopped({ 'slot-over-time': '90\n' }) }], log), []))
    expect(log).toEqual(['run box'])
    expect(r).toMatchObject({ kind: 'red', why: expect.stringContaining('the transport timed out') })
  })
  it('the connection lost (255) with `slot-over-time` before the start: not re-admitted, the run moves on', async () => {
    const log: string[] = []
    const r = await remoteRun(input([BOX]), deps(fake([{ code: 255, stdout: stopped({ 'slot-over-time': '90\n' }), before: true }], log), []))
    expect(log).toEqual(['run box'])
    expect(r).toEqual({ kind: 'local', reason: 'no target could start the run' })
  })
  it('CONTROL: a plain stop at the bound (137) is still re-admitted once', async () => {
    const log: string[] = []
    await remoteRun(input([BOX]), deps(fake([{ code: 137, stdout: stopped({ 'slot-over-time': '90\n' }) }, { code: 0, stdout: whole('0\n') }], log), []))
    expect(log).toEqual(['run box', 'run box'])
  })
})

describe("round 4, P2-2: a refused INNER archive (the run's own tar) supplies no mark either", () => {
  /** The script's own tar, whole, with `marks` and a run.tar that has an entry outside its folder. */
  const badInner = (marks: Record<string, string>) =>
    rawTar([{ name: 'rc', body: '137\n' }, { name: 'top', body: '/target/top' }, ...Object.entries(marks).map(([name, body]) => ({ name, body })), { name: 'run.tar', body: rawTar([{ name: '../escape', body: 'x' }]) }])
  it('`slot-oom` beside it (started): RED for the refusal, not for memory', async () => {
    const r = await remoteRun(input([BOX]), deps(fake([{ code: 137, stdout: badInner({ 'slot-oom': '12288\n' }) }], []), []))
    expect(r).toMatchObject({ kind: 'red', why: expect.stringMatching(/^the result is refused: in the run's own tar, an entry outside the result folder/) })
  })
  it('`slot-over-time` beside it (started): RED for the refusal, not re-admitted', async () => {
    const log: string[] = []
    const r = await remoteRun(input([BOX]), deps(fake([{ code: 137, stdout: badInner({ 'slot-over-time': '90\n' }) }, { code: 0, stdout: whole('0\n') }], log), []))
    expect(log).toEqual(['run box'])
    expect(r).toMatchObject({ kind: 'red', why: expect.stringMatching(/^the result is refused: in the run's own tar/) })
  })
  it('`slot-unstopped` beside it: the target is not parked', async () => {
    const parks: string[] = []
    const r = await remoteRun(input([BOX]), parking(fake([{ code: 0, stdout: badInner({ 'slot-unstopped': 'dvt-r1-9.scope\n' }) }], []), [], parks))
    expect(r).toMatchObject({ kind: 'red', why: expect.stringMatching(/^the result is refused: in the run's own tar/) })
    expect(parks).toEqual([])
  })
  it('round 5, P2-4: an inner tar with only ONE zero block at its end, `slot-oom` beside it: RED for the refusal, not for memory', async () => {
    const inner = rawTar([{ name: 'modules', body: NO_MODULES }])
    const cut = rawTar([{ name: 'rc', body: '137\n' }, { name: 'top', body: '/target/top' }, { name: 'slot-oom', body: '12288\n' }, { name: 'run.tar', body: inner.subarray(0, inner.length - 512) }])
    const r = await remoteRun(input([BOX]), deps(fake([{ code: 137, stdout: cut }], []), []))
    expect(r).toMatchObject({ kind: 'red', why: "the result is refused: in the run's own tar, the archive has no end" })
  })
  it('round 5, P2-4: the script\'s own tar with only ONE zero block, `slot-unstopped` in it: RED for the refusal, the target not parked', async () => {
    const parks: string[] = []
    const full = rawTar([{ name: 'rc', body: '0\n' }, { name: 'top', body: '/target/top' }, { name: 'slot-unstopped', body: 'dvt-r1-9.scope\n' }])
    const r = await remoteRun(input([BOX]), parking(fake([{ code: 0, stdout: full.subarray(0, full.length - 512) }], []), [], parks))
    expect(r).toMatchObject({ kind: 'red', why: 'the result is refused: the archive has no end' })
    expect(parks).toEqual([])
  })
  it('CONTROL: the same marks with a whole inner tar: the mark counts (memory)', async () => {
    const goodInner = rawTar([{ name: 'rc', body: '137\n' }, { name: 'top', body: '/target/top' }, { name: 'slot-oom', body: '12288\n' }, { name: 'run.tar', body: rawTar([{ name: 'modules', body: NO_MODULES }]) }])
    const r = await remoteRun(input([BOX]), deps(fake([{ code: 137, stdout: goodInner }], []), []))
    expect(r).toMatchObject({ kind: 'red', why: expect.stringMatching(/killed for memory/) })
  })
})
