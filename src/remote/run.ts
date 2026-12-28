// One remote run: the targets in order. Each is first put to THE POLICY (with the target in its
// context, before any call to it: a refused target is skipped and the next one asked; when every
// target asked refuses, the run is refused), then asked whether it answers, then given the run.
//
// THE FAILURE RULES:
// - A target that does not answer in `answerMs` (30 s) is PARKED for `parkMs` (10 minutes): no run
//   calls it in that time. The run goes on to the next target.
// - A run MOVES to the next target, and after the last one runs here, ONLY BEFORE IT STARTED:
//   until the target prints `dvitest: started <run>` (the target's queue admitted it), any failure
//   (no answer, not ready, the install failed, the connection dropped) moves it, with one line why.
// - ONCE IT STARTED there is no retry, on any target: a retry hides a flaky test. Whatever comes
//   back is the result; a result that is not whole is RED and names the target, never green and
//   never skipped. A connection lost after the start (the keepalive gave up, exit 255) parks the
//   target too.
// - THE TRANSPORT'S STATUS COUNTS WITH A WHOLE REPORT: 255 (connection) and 124 (timeout) are RED,
//   and so is any other non-zero status when the run's own exit code is 0.
// - A TRANSPORT THAT THROWS is one more failure: before the start the run moves, after it RED.
// - THE SAME FILES: a whole report whose test files are not the files resolved here (`expected`:
//   after the filters and --shard) is RED, and the line names the files (result.ts).
// - THE MODULE NET: a run that loaded a module from outside its tree on the target is RED, and the
//   line names the modules from the top (modules.ts).
// - A SLOT TARGET'S MARKS (script.ts), read also when the run ended before vitest started (the
//   install runs in the slot): a scope killed for its memory (`slot-oom`) is RED, naming the
//   evidence and the slot's memory. A run the lease bound stopped (`slot-over-time`) with no whole
//   report is NOT RUN: it is admitted once more (the targets in order again; the one retry that
//   exists, because nothing of it ran to the end), and not run twice it comes back here as no target
//   having run it. A whole report keeps its own verdict, and a run that said a test failed before
//   the stop (`dvitest: failed <run>`) is RED. A transport that failed (255, 124) is never
//   re-admitted: started, it is RED; not started, the run moves on. A scope the target could not show
//   empty after its stop (`slot-unstopped`) PARKS the target; the run keeps its verdict.
// - MARKS COME ONLY FROM A RESULT THAT IS ACCEPTED WHOLE (result.ts): its own tar and the run's tar
//   inside it; a refused one supplies none, and a started run is RED for the refusal.
// - A SLOT TARGET'S STATE is read before EVERY attempt there (`admit`): a busy one is skipped.
//   A BROKER OUT OF CAPACITY IS A FULL TARGET: a slot target with no free slot or CI jobs waiting at
//   that read, or whose claim answers a capacity word (slot.ts busyIsCapacity), counts as full, as a
//   limited target at its limit does, so a run whose every attempt found its target full goes back
//   into the start's wait (`rewait`). `off` and the setup words, a broker that did not answer, an
//   answer that cannot be read, a transport that cannot ask and a read stopped by us are not full:
//   waiting does not change them, so the run runs here as before.
// - A LIMITED TARGET (`maxInFlight`, a machine-file key; route.ts limitOf) on the auto route takes a PLACE
//   before every attempt there (queue/inflight.ts takePlace), after the policy and the slot's state
//   and BEFORE the probe, so a run that probes holds its place: under the short lock, the count of
//   this machine's live tickets for it, and under the limit this attempt's ticket. At the limit (or
//   when it cannot be counted: no queue folder, a lock or a ticket that cannot be made) it is skipped
//   as a busy slot target is, one line, and the reason goes to `limitNote`. The ticket goes back on
//   EVERY exit of the attempt (one finally): a probe with no answer, a Ctrl-C, a throw, a move to the
//   next target, a re-admission (which counts again). The send's facts (`limit` on the outcome:
//   maxInFlight, inFlightAtSend, sentAt, leftAt) are one object, and leftAt is set at the release,
//   so a row written later reads it. The manual route takes no place; its ticket still counts. When
//   every attempt was skipped only because its target was full, the outcome says so (`full`).
//
// THE RUN ON THE TARGET (`runMs`, display only): from the target's `started` line to its `ended`
// line (printed after the run gave its slot back there, plugin.ts), both stamped HERE with a
// monotonic clock (`mono`), so neither the machines' skew nor a step of the wall clock enters it.
// An `ended` line counts only after `started`, and the last one wins; a time that is not finite or
// is negative is left out. It never changes a verdict.
import { ANSWER_MS, BROKER_SAYS, noAnswer, PARK_MS, REASON, type CheckOutcome } from './health.js'
import { moduleProblem } from './modules.js'
import { fileSetProblem, readResult, resultFiles, type RanFile } from './result.js'
import { limitOf } from './route.js'
import { busyIsCapacity, claimBusyWord, LEASE_MAX_MIN, SLOT_OOM, SLOT_OVER_TIME, SLOT_UNSTOPPED } from './slot.js'
import type { InFlight, InFlightTicket, Place, PlaceWhy } from '../queue/inflight.js'
import type { Fields } from '../queue/record.js'
import type { RemoteOptions, Target, Transport, TransportResult, TransportRun } from './types.js'

export interface RemoteInput {
  opts: RemoteOptions
  /** The targets to try, in order. */
  targets: Target[]
  top: string
  cwd: string
  run: string
  /** The script for a target. */
  script: (t: Target) => string
  history: TransportRun['history']
  /** THE ONE LIST, staged: what every target gets. */
  send: TransportRun['send']
  gitDir: (t: Target) => string
  localVersion: string
  /** The test files vitest resolved here, after the filters and --shard: the target must run these. */
  expected: readonly RanFile[]
  /** Where the result is read into. */
  into: string
  /** The queue folder; null or absent when the queue is off. */
  queueDir?: string | null
  /** The tree the run came from (a folder name), for the in-flight file. */
  tree?: string
  /** How the run was routed: `manual` (DVITEST_TARGET) takes no place on a limited target. Default:
   *  auto. */
  route?: 'auto' | 'manual'
}

/** The facts of a send to a limited target; `leftAt` is set when its ticket goes back. */
export interface SendFacts {
  maxInFlight: number
  inFlightAtSend: number
  sentAt: number
  leftAt?: number
}

/** The policy's answer for one target: the row's fields, and a refusal when it refuses. */
export type Asked = { fields: Fields; refuse?: string }

export interface RemoteDeps {
  out: (line: string) => void
  /** THE POLICY, for this target; asked before any call to it. */
  ask: (t: Target) => Promise<Asked>
  /** The target's stderr, passed on as it comes. */
  stderr: (chunk: Buffer) => void
  transportFor: (t: Target) => Transport
  isParked: (name: string) => boolean
  park: (name: string, until: number) => void
  /** Each outcome of this attempt's check of a target, for its health (health.ts `healthOf` decides
   *  what is recorded). Absent: nothing is recorded. */
  health?: (name: string, o: CheckOutcome) => void
  now: () => number
  /** A monotonic clock (ms) for the run's time on the target. Default: performance.now. */
  mono?: () => number
  /** Aborted on Ctrl-C. */
  signal: AbortSignal
  /** Makes the attempt's in-flight file (queue/inflight.ts); absent: `enterInFlight` below. */
  inFlight?: (dir: string, f: InFlight, o?: { unique?: boolean }) => Promise<InFlightTicket | null>
  /** A slot target's broker state, read before EVERY attempt there (the first, a fallback, the
   *  re-admission): why it cannot be claimed, with what the read found, or null (free). */
  admit?: (t: Target, signal: AbortSignal) => Promise<SlotRead | null>
  /** Takes a place on a limited target (queue/inflight.ts takePlace); absent: that one. */
  place?: (dir: string, f: InFlight, max: number) => Promise<Place>
  /** Each reason this attempt found a limited target full (also one that did not skip it); `said`:
   *  this attempt's own line already names it. */
  limitNote?: (target: string, why: PlaceWhy, said?: boolean, folder?: boolean) => boolean | void
  /** A slot target counted as full at this send because its broker had no capacity (its state read
   *  or its claim): the wait that follows says why it takes the target. */
  slotFull?: (target: string) => void
  /** How long the short lock of a limit is waited for (ms); default: PLACE_LOCK_MS (2 s). */
  limitLockMs?: number
  /** The start sends a run whose every target was full back into its wait: such a run never says
   *  it is "running here". */
  rewait?: boolean
}

export type Outcome =
  /** `full`: every attempt was skipped only because its limited target was full (start.ts then
   *  waits again, while its wait's bound allows). */
  | { kind: 'local'; reason: string; full?: true }
  | { kind: 'refused'; message: string; fields: Fields }
  /** `runMs`: from the target's `started` line to its `ended` line, when both came (see above). */
  /** `limit`: the facts of a send to a limited target (its leftAt is set once its ticket went back). */
  | { kind: 'merged'; target: string; blobDir: string; rc: number; ms: number; fields: Fields; waitMs?: number; runMs?: number; limit?: SendFacts }
  | { kind: 'red'; target: string; why: string; ms: number; fields: Fields; waitMs?: number; runMs?: number; limit?: SendFacts }
  /** `ending`: the run started there (the transport reached its launch step, or the started mark was
   *  seen), and the far side ends it (within `withinS` seconds, when the transport can say); absent:
   *  nothing had started there (the push, the sync). */
  | { kind: 'stopped'; target: string; ms: number; ending?: { withinS?: number } }

class NoAnswer extends Error {}

/** A slot broker that did not answer (the state read before an attempt, start.ts, and the claim in
 *  the script, script.ts): the target cannot take the run. */
export const BROKER_SILENT = REASON.brokerSilent

/** A slot target's state read that found no free slot: the broker's own answer (busy with its word;
 *  silent; unreadable, slot.ts slotAnswer), a transport that cannot ask, or a read stopped by us; with
 *  why, for the line. Only a busy word that is capacity (slot.ts busyIsCapacity) makes the target full. */
export type SlotRead = { state: 'busy'; why: string; word: string } | { state: 'silent' | 'unreadable' | 'cannot-ask' | 'stopped'; why: string }

/** The probe, bounded: a probe that has not answered after `ms` is aborted and counts as none.
 *  Answers null, or the transport's first line (`said`) and the outcome for the target's health. */
async function answers(tr: Transport, t: Target, ms: number, outer: AbortSignal): Promise<{ said: string; outcome: CheckOutcome } | null> {
  const ctl = new AbortController()
  const onAbort = () => ctl.abort()
  outer.addEventListener('abort', onAbort, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      tr.probe(t, { answerMs: ms, signal: ctl.signal }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new NoAnswer(noAnswer(ms))), ms)
      }),
    ])
    return null
  } catch (e) {
    const said = e instanceof Error ? e.message.split('\n')[0]! : String(e)
    return { said, outcome: e instanceof NoAnswer ? { kind: 'probe', answer: 'no-answer', ms } : { kind: 'probe', answer: 'error' } }
  } finally {
    clearTimeout(timer)
    ctl.abort()
    outer.removeEventListener('abort', onAbort)
  }
}

/** queue/inflight.ts's enterInFlight, imported at the point of use: it needs the native lock module,
 *  and the plugin must load where that module cannot. A module that cannot load is no file, as any
 *  other failure there. */
async function enterInFlight(dir: string, f: InFlight, o: { unique?: boolean } = {}): Promise<InFlightTicket | null> {
  let mod: typeof import('../queue/inflight.js')
  try {
    mod = await import('../queue/inflight.js')
  } catch {
    return null
  }
  return mod.enterInFlight(dir, f, o)
}

/** queue/inflight.ts's takePlace, imported at the point of use (as enterInFlight): a module that
 *  cannot load is no ticket, so the target cannot be counted and takes no run. */
async function takePlace(dir: string, f: InFlight, max: number, d: RemoteDeps): Promise<Place> {
  if (d.place !== undefined) return d.place(dir, f, max)
  let mod: typeof import('../queue/inflight.js')
  try {
    mod = await import('../queue/inflight.js')
  } catch {
    return { kind: 'no-ticket', detail: 'the lock module cannot be loaded' }
  }
  return mod.takePlace(dir, f, max, { now: d.now, signal: d.signal, ...(d.inFlight === undefined ? {} : { write: (dir: string, f: InFlight) => d.inFlight!(dir, f, { unique: true }) }), ...(d.limitLockMs === undefined ? {} : { lockMs: d.limitLockMs }) })
}

/** The line of a limited target that takes no run now. */
function fullLine(name: string, max: number, p: Exclude<Place, { kind: 'taken' }>): string {
  switch (p.kind) {
    case 'full':
      return `target "${name}" is full (${p.count} of ${max} runs of this machine in flight)`
    case 'unreadable':
      return `target "${name}" counts as full (${p.detail ?? `${p.unreadable} of its ${p.count} in-flight files cannot be read`})`
    case 'lock':
      return `target "${name}" counts as full (the lock of its limit cannot be taken: ${p.detail ?? 'unknown'})`
    case 'no-ticket':
      return `target "${name}" counts as full (the run cannot be counted: ${p.detail ?? 'no in-flight file can be made'})`
  }
}

const mins = (ms: number) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`)

export async function remoteRun(i: RemoteInput, d: RemoteDeps): Promise<Outcome> {
  const answerMs = i.opts.health?.answerMs ?? ANSWER_MS
  const parkMs = i.opts.health?.parkMs ?? PARK_MS
  const t0 = d.now()
  const mono = d.mono ?? (() => performance.now())
  const started = `dvitest: started ${i.run}`
  let refused: Asked | null = null
  let admitted = false
  let readmitted = false
  // the policy is asked once per target, also on a second admission
  const policy = new Map<string, Asked>()
  // the attempts (a target parked or refused by the policy is none), and those skipped only because
  // their limited target was full
  let attempts = 0
  let fullSkips = 0
  for (let k = 0; k < i.targets.length; k++) {
    const t = i.targets[k]!
    // EVERY OUTCOME of this attempt goes through the one classifier (health.ts healthOf)
    const note = (o: CheckOutcome) => d.health?.(t.name, o)
    const stop = (): Outcome => (note({ kind: 'stopped' }), { kind: 'stopped', target: t.name, ms: d.now() - t0 })
    // a run whose every attempt so far was full may go back into the start's wait: its line says
    // neither "here" nor "waiting" (the start's next line says which)
    const next = () =>
      k + 1 < i.targets.length ? `trying "${i.targets[k + 1]!.name}"` : d.rewait === true && fullSkips > 0 && fullSkips === attempts ? 'no target is left to try' : 'running here'
    if (d.isParked(t.name)) {
      d.out(`dvitest: target "${t.name}" is parked (it did not answer lately) — ${next()}`)
      continue
    }
    // THE POLICY FIRST, for this target: a refusal skips it, and nothing is sent to it
    const asked = policy.get(t.name) ?? (await d.ask(t))
    policy.set(t.name, asked)
    if (d.signal.aborted) return stop()
    if (asked.refuse !== undefined) {
      refused = asked
      d.out(`dvitest: the policy refuses target "${t.name}" (${asked.refuse}) — ${k + 1 < i.targets.length ? `asking for "${i.targets[k + 1]!.name}"` : 'no target is left'}`)
      continue
    }
    admitted = true
    attempts++
    // A SLOT TARGET'S STATE, read again for this attempt: busy -> nothing is sent there
    if (t.slot !== undefined && d.admit !== undefined) {
      // the run's own abort ends the read (Ctrl-C)
      const busy = await d.admit(t, d.signal).catch((): SlotRead => ({ state: 'stopped', why: 'the read was stopped' }))
      if (d.signal.aborted) return stop()
      if (busy !== null) {
        // the read itself reported its outcome (start.ts askSlot); counted before the line, which says it
        if (busy.state === 'busy' && busyIsCapacity(busy.word)) {
          fullSkips++
          d.slotFull?.(t.name)
        }
        d.out(`dvitest: target "${t.name}" has no free slot (${busy.why}) — ${next()}`)
        continue
      }
    }
    // A LIMITED TARGET: its place, before the probe; given back on every exit of the attempt below
    const max = i.route === 'manual' ? undefined : limitOf(i.opts, t.name)
    const label = (): InFlight => ({ runId: i.run, target: t.name, since: d.now(), files: i.expected.length, ...(i.tree === undefined ? {} : { tree: i.tree }) })
    let flying: InFlightTicket | null = null
    let send: SendFacts | undefined
    let gone = false
    // THE RELEASE, once: leftAt stamped before the ticket's unlink
    const leave = () => {
      if (gone) return
      gone = true
      if (send !== undefined) send.leftAt = d.now()
      flying?.leave()
    }
    try {
      if (max !== undefined) {
        const p: Place = i.queueDir ? await takePlace(i.queueDir, label(), max, d) : { kind: 'no-ticket', detail: 'the queue is off' }
        if (p.kind === 'taken') {
          flying = p.ticket
          send = { maxInFlight: max, inFlightAtSend: p.count, sentAt: p.sentAt }
        }
        // ONE LINE for an unreadable ticket: the skip line names it when it decided the skip
        if ((p.unreadable ?? 0) > 0) d.limitNote?.(t.name, 'unreadable', p.kind === 'unreadable')
        if (d.signal.aborted) return stop()
        if (p.kind !== 'taken') {
          if (p.kind === 'full') fullSkips++
          // ONE FOLDER LINE A RUN: a folder this run already named is not named again
          const named = d.limitNote?.(t.name, p.kind, p.kind === 'unreadable', p.folder === true) === true
          d.out(`dvitest: ${named ? `target "${t.name}" counts as full (for the folder named above)` : fullLine(t.name, max, p)} — ${next()}`)
          continue
        }
      }
      const tr = d.transportFor(t)
      const silent = await answers(tr, t, answerMs, d.signal)
      if (d.signal.aborted) return stop()
      if (silent !== null) {
        d.park(t.name, d.now() + parkMs)
        note(silent.outcome)
        d.out(`dvitest: target "${t.name}" did not answer (${silent.said}) — parked for ${mins(parkMs)}, ${next()}`)
        continue
      }
      note({ kind: 'probe', answer: 'answered' })
      // THE ATTEMPT IN FLIGHT, for a status reader (queue/inflight.ts): a file that cannot be made is
      // no file, never a change to the run (a limited target's was made with its place)
      // A TARGET THAT HAS A LIMIT gets the new name on every route (a manual run too): a reused old name
      // is one a late sweep of an older attempt could unlink, and the auto runs would count one too few
      if (max === undefined) flying = i.queueDir ? await (d.inFlight ?? enterInFlight)(i.queueDir, label(), { unique: limitOf(i.opts, t.name) !== undefined }) : null
      let seen = false
      // the target role says `dvitest: failed <run>` at the first failed test (plugin.ts)
      let failedSaid = false
      const failed = `dvitest: failed ${i.run}`
      // THE WAIT ON THE TARGET: from the hand-off to the transport to the target's `started` line
      // (the send, the install and the wait in the target's queue)
      const handed = d.now()
      let waitMs: number | undefined
      // THE RUN ON THE TARGET, on the monotonic clock: from the `started` line to the last `ended` line
      let startMono: number | undefined
      let endMono: number | undefined
      const see = () => {
        if (!seen) {
          waitMs = d.now() - handed
          startMono = mono()
          // THE TARGET TOOK THE RUN: the one ok of its health (a probe that answers is not enough)
          note({ kind: 'started' })
        }
        seen = true
      }
      const said = new StderrMarks(started, failed, see, { endedLine: `dvitest: ended ${i.run}`, onEnded: () => (endMono = mono()) })
      const ran = (): { runMs?: number } => {
        if (startMono === undefined || endMono === undefined) return {}
        const ms = endMono - startMono
        return Number.isFinite(ms) && ms >= 0 ? { runMs: ms } : {}
      }
      // the send's facts, as ONE object: its leftAt is set at the release, after the outcome is made
      const lim = (): { limit?: SendFacts } => (send === undefined ? {} : { limit: send })
      let res: TransportResult
      try {
        // Ctrl-C while the file was made: no transport call
        if (d.signal.aborted) return stop()
        res = await tr.run({
          target: t,
          run: i.run,
          top: i.top,
          cwd: i.cwd,
          script: i.script(t),
          history: t.history === false ? null : i.history,
          send: i.send,
          answerMs,
          gitDir: i.gitDir(t),
          signal: d.signal,
          onStderr: (chunk) => {
            said.push(chunk.toString('utf8'))
            d.stderr(chunk)
          },
        })
      } catch (e) {
        // A TRANSPORT THAT FAILS (throws) is classified as any other failure: before the start the
        // run moves, after it the run is RED and names the target; never a retry after the start
        if (d.signal.aborted) return stop()
        const msg = e instanceof Error ? e.message.split('\n')[0]! : String(e)
        note({ kind: 'transport-threw', started: seen })
        if (!seen) {
          d.out(`dvitest: target "${t.name}" could not start the run (the transport failed: ${msg}) — ${next()}`)
          continue
        }
        return { kind: 'red', target: t.name, why: `the transport failed after the run started: ${msg}`, ms: d.now() - t0, fields: asked.fields, waitMs, ...ran(), ...lim() }
      } finally {
        leave()
      }
      failedSaid = said.failed
      const notReady = said.notReady
      // the far side has a run to end once the transport reached its launch step (the install runs from there on),
      // or the started mark was seen; a stop in the push or the sync had started nothing
      if (d.signal.aborted) return (note({ kind: 'stopped' }), { kind: 'stopped', target: t.name, ms: d.now() - t0, ...(res.launched === true || seen ? { ending: tr.stopWithinS === undefined ? {} : { withinS: tr.stopWithinS } } : {}) })
      // A SLOT TARGET'S MARKS, read whether or not vitest started (the install runs in the slot too);
      // they come from the script's own folder, which the run cannot write (script.ts)
      // ONLY FROM A RESULT THAT IS ACCEPTED WHOLE, its own tar and the run's inside it (result.ts): a
      // refused one supplies no mark (no memory verdict, no re-admission, no park)
      const accepted = t.slot === undefined ? null : resultFiles(res.stdout)
      const marks = accepted === null || typeof accepted === 'string' ? new Map<string, Buffer>() : accepted
      const unstopped = marks.get(SLOT_UNSTOPPED)?.toString('utf8').trim()
      if (unstopped !== undefined) {
        d.park(t.name, d.now() + parkMs)
        note({ kind: 'scope-unstopped' })
        d.out(`dvitest: target "${t.name}": the run's scope ${/^[A-Za-z0-9@._-]{1,80}$/.test(unstopped) ? unstopped : 'of the run'} could not be shown empty — parked for ${mins(parkMs)}`)
      }
      const ms = d.now() - t0
      // THE TRANSPORT'S EXIT once the run started, noted before the report is read here (a local
      // extraction that throws must not hide a lost connection)
      if (seen) note({ kind: 'ended', code: res.code })
      const oom = marks.get(SLOT_OOM)?.toString('utf8').trim()
      if (oom !== undefined && !seen) note({ kind: 'slot-mark', mark: 'oom', started: false, code: res.code })
      if (oom !== undefined) return { kind: 'red', target: t.name, why: `the run was killed for memory (the scope's result is oom-kill; its limit was ${/^\d+$/.test(oom) ? oom : t.slot!.memoryMiB} MiB)`, ms, fields: asked.fields, waitMs, ...ran(), ...lim() }
      // A REPORT THAT CANNOT BE WRITTEN HERE (the disk is full, the folder is gone) after the start:
      // RED, with the target and the send's facts, never a throw that loses them, never a retry
      let r: ReturnType<typeof readResult> | null = null
      if (seen) {
        try {
          r = readResult(res.stdout, i.into, i.localVersion, i.top, i.run)
        } catch (e) {
          const msg = e instanceof Error ? e.message.split('\n')[0]! : String(e)
          return { kind: 'red', target: t.name, why: `the run's report could not be written here: ${msg}`, ms, fields: asked.fields, waitMs, ...ran(), ...lim() }
        }
      }
      // a transport that failed is not the lease bound: never admitted again
      if (marks.has(SLOT_OVER_TIME) && (r === null || !r.ok) && res.code !== 255 && res.code !== 124) {
        note({ kind: 'slot-mark', mark: 'over-time', started: seen, code: res.code })
        const bound = `held a slot past ${i.opts.leaseMaxMin ?? LEASE_MAX_MIN} min`
        if (failedSaid) return { kind: 'red', target: t.name, why: `a test failed before the run ${bound}, and no whole report came back`, ms, fields: asked.fields, waitMs, ...ran(), ...lim() }
        const line = `not run: ${bound}`
        if (!readmitted) {
          readmitted = true
          d.out(`dvitest: target "${t.name}": ${line} — admitted once more`)
          k = -1
          continue
        }
        return { kind: 'local', reason: `target "${t.name}": ${line}` }
      }
      if (r === null) {
        // the script names the slot broker's answer at the claim (script.ts): busy, or no answer
        const claim = res.code !== 125 ? null : notReady.startsWith(BROKER_SAYS) ? 'busy' : notReady.startsWith(BROKER_SILENT) ? 'silent' : notReady.startsWith(REASON.brokerUnreadable) ? 'unreadable' : null
        note({ kind: 'not-started', code: res.code, claim })
        // TAKEN AT THE CLAIM (the state read said free, then the slot went): full, as at the read
        if (claim === 'busy' && busyIsCapacity(claimBusyWord(notReady.slice(BROKER_SAYS.length)) ?? '')) {
          fullSkips++
          d.slotFull?.(t.name)
        }
        const why =
          res.code === 125 ? (notReady === '' ? 'not ready' : `not ready: ${notReady}`) : res.code === 255 ? REASON.connectionFailed : res.code === 124 ? REASON.timedOut : `it ended with exit code ${res.code} before the run started`
        d.out(`dvitest: target "${t.name}" could not start the run (${why}) — ${next()}`)
        continue
      }
      // STARTED: whatever comes back is the result; no other target is tried
      // THE TRANSPORT'S OWN STATUS counts, also when a whole report came back: a connection that
      // failed (255: the keepalive gave up on a target that stopped answering; the target is parked)
      // or a transport that timed out (124) is RED; so is any other non-zero status of a run whose
      // own exit code is 0 (its health was noted above)
      let lost = ''
      if (res.code === 255) {
        d.park(t.name, d.now() + parkMs)
        lost = `the connection to the target was lost — parked for ${mins(parkMs)}`
      } else if (res.code === 124) lost = 'the transport timed out'
      if (!r.ok) return { kind: 'red', target: t.name, why: `${r.why}${lost === '' ? '' : `; ${lost}`}`, ms, fields: asked.fields, waitMs, ...ran(), ...lim() }
      if (lost !== '') return { kind: 'red', target: t.name, why: `${lost} (a report came back, and is not used)`, ms, fields: asked.fields, waitMs, ...ran(), ...lim() }
      if (res.code !== 0 && r.rc === 0) {
        return { kind: 'red', target: t.name, why: `the transport ended with exit code ${res.code}, and the run's own exit code was 0`, ms, fields: asked.fields, waitMs, ...ran(), ...lim() }
      }
      const other = fileSetProblem(i.top, i.expected, r.files)
      if (other !== null) return { kind: 'red', target: t.name, why: other, ms, fields: asked.fields, waitMs, ...ran(), ...lim() }
      const loaded = moduleProblem(r.top, r.modules)
      if (loaded !== null) return { kind: 'red', target: t.name, why: loaded, ms, fields: asked.fields, waitMs, ...ran(), ...lim() }
      return { kind: 'merged', target: t.name, blobDir: r.blobDir, rc: r.rc, ms, fields: asked.fields, waitMs, ...ran(), ...lim() }
    } finally {
      leave()
    }
  }
  if (!admitted && refused !== null) return { kind: 'refused', message: refused.refuse!, fields: refused.fields }
  return { kind: 'local', reason: 'no target could start the run', ...(fullSkips > 0 && fullSkips === attempts ? { full: true as const } : {}) }
}

/** The most of one stderr line the marks are read from: a longer line is no mark (a not-ready line
 *  keeps the first this many characters of its reason). */
const LINE_KEEP = 4096

/** THE MARKS ON A RUN'S STDERR, read as it comes, with bounded memory: the start line, the first
 *  failed test (after the start), each end line (after the start; `onEnded` at each, so the last
 *  wins), and the last not-ready line. A line may come in many chunks; only the first LINE_KEEP
 *  characters of the unfinished one are kept. */
export class StderrMarks {
  started = false
  failed = false
  ended = false
  notReady = ''
  private line = ''
  private long = false
  constructor(
    private readonly startedLine: string,
    private readonly failedLine: string,
    private readonly onStarted: () => void = () => {},
    private readonly marks: { endedLine?: string; onEnded?: () => void } = {},
  ) {}
  /** The next chunk of stderr, as text. */
  push(text: string): void {
    let at = 0
    for (;;) {
      const nl = text.indexOf('\n', at)
      this.add(nl === -1 ? text.slice(at) : text.slice(at, nl))
      if (nl === -1) break
      this.end()
      at = nl + 1
    }
    // the start line before its newline counts
    if (!this.long && this.line.trim() === this.startedLine) this.start()
  }
  /** How much of the unfinished line is kept. */
  kept(): number {
    return this.line.length
  }
  private add(piece: string): void {
    if (this.long) return
    const room = LINE_KEEP - this.line.length
    if (piece.length > room) {
      this.line += piece.slice(0, room)
      this.long = true
    } else this.line += piece
  }
  private end(): void {
    const l = this.line
    const long = this.long
    this.line = ''
    this.long = false
    if (!long) {
      if (l.trim() === this.startedLine) this.start()
      if (this.started && l.trim() === this.failedLine) this.failed = true
      if (this.started && this.marks.endedLine !== undefined && l.trim() === this.marks.endedLine) {
        this.ended = true
        this.marks.onEnded?.()
      }
    }
    const m = /dvitest: target not ready: (.*)$/.exec(l)
    if (m) this.notReady = m[1]!
  }
  private start(): void {
    if (!this.started) this.onStarted()
    this.started = true
  }
}
