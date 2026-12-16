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
//
// THE RUN ON THE TARGET (`runMs`, display only): from the target's `started` line to its `ended`
// line (printed after the run gave its slot back there, plugin.ts), both stamped HERE with a
// monotonic clock (`mono`), so neither the machines' skew nor a step of the wall clock enters it.
// An `ended` line counts only after `started`, and the last one wins; a time that is not finite or
// is negative is left out. It never changes a verdict.
import { ANSWER_MS, BROKER_SAYS, noAnswer, PARK_MS, REASON, type CheckOutcome } from './health.js'
import { moduleProblem } from './modules.js'
import { fileSetProblem, readResult, resultFiles, type RanFile } from './result.js'
import { LEASE_MAX_MIN, SLOT_OOM, SLOT_OVER_TIME, SLOT_UNSTOPPED } from './slot.js'
import type { InFlight, InFlightTicket } from '../queue/inflight.js'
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
  inFlight?: (dir: string, f: InFlight) => Promise<InFlightTicket | null>
  /** A slot target's broker state, read before EVERY attempt there (the first, a fallback, the
   *  re-admission): why it is busy, or null. */
  admit?: (t: Target, signal: AbortSignal) => Promise<string | null>
}

export type Outcome =
  | { kind: 'local'; reason: string }
  | { kind: 'refused'; message: string; fields: Fields }
  /** `runMs`: from the target's `started` line to its `ended` line, when both came (see above). */
  | { kind: 'merged'; target: string; blobDir: string; rc: number; ms: number; fields: Fields; waitMs?: number; runMs?: number }
  | { kind: 'red'; target: string; why: string; ms: number; fields: Fields; waitMs?: number; runMs?: number }
  /** `ending`: the run started there (the transport reached its launch step, or the started mark was
   *  seen), and the far side ends it (within `withinS` seconds, when the transport can say); absent:
   *  nothing had started there (the push, the sync). */
  | { kind: 'stopped'; target: string; ms: number; ending?: { withinS?: number } }

class NoAnswer extends Error {}

/** A slot broker that did not answer (the state read before an attempt, start.ts, and the claim in
 *  the script, script.ts): the target cannot take the run. */
export const BROKER_SILENT = REASON.brokerSilent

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
async function enterInFlight(dir: string, f: InFlight): Promise<InFlightTicket | null> {
  let mod: typeof import('../queue/inflight.js')
  try {
    mod = await import('../queue/inflight.js')
  } catch {
    return null
  }
  return mod.enterInFlight(dir, f)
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
  for (let k = 0; k < i.targets.length; k++) {
    const t = i.targets[k]!
    // EVERY OUTCOME of this attempt goes through the one classifier (health.ts healthOf)
    const note = (o: CheckOutcome) => d.health?.(t.name, o)
    const stop = (): Outcome => (note({ kind: 'stopped' }), { kind: 'stopped', target: t.name, ms: d.now() - t0 })
    const next = k + 1 < i.targets.length ? `trying "${i.targets[k + 1]!.name}"` : 'running here'
    if (d.isParked(t.name)) {
      d.out(`dvitest: target "${t.name}" is parked (it did not answer lately) — ${next}`)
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
    // A SLOT TARGET'S STATE, read again for this attempt: busy -> nothing is sent there
    if (t.slot !== undefined && d.admit !== undefined) {
      // the run's own abort ends the read (Ctrl-C)
      const busy = await d.admit(t, d.signal).catch(() => 'the read was stopped')
      if (d.signal.aborted) return stop()
      if (busy !== null) {
        // the read itself reported its outcome (start.ts askSlot)
        d.out(`dvitest: target "${t.name}" has no free slot (${busy}) — ${next}`)
        continue
      }
    }
    const tr = d.transportFor(t)
    const silent = await answers(tr, t, answerMs, d.signal)
    if (d.signal.aborted) return stop()
    if (silent !== null) {
      d.park(t.name, d.now() + parkMs)
      note(silent.outcome)
      d.out(`dvitest: target "${t.name}" did not answer (${silent.said}) — parked for ${mins(parkMs)}, ${next}`)
      continue
    }
    note({ kind: 'probe', answer: 'answered' })
    // THE ATTEMPT IN FLIGHT, for a status reader (queue/inflight.ts): a file that cannot be made is
    // no file, never a change to the run
    const flying = i.queueDir ? await (d.inFlight ?? enterInFlight)(i.queueDir, { runId: i.run, target: t.name, since: d.now(), files: i.expected.length, ...(i.tree === undefined ? {} : { tree: i.tree }) }) : null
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
        d.out(`dvitest: target "${t.name}" could not start the run (the transport failed: ${msg}) — ${next}`)
        continue
      }
      return { kind: 'red', target: t.name, why: `the transport failed after the run started: ${msg}`, ms: d.now() - t0, fields: asked.fields, waitMs, ...ran() }
    } finally {
      flying?.leave()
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
    if (oom !== undefined) return { kind: 'red', target: t.name, why: `the run was killed for memory (the scope's result is oom-kill; its limit was ${/^\d+$/.test(oom) ? oom : t.slot!.memoryMiB} MiB)`, ms, fields: asked.fields, waitMs, ...ran() }
    const r = seen ? readResult(res.stdout, i.into, i.localVersion, i.top, i.run) : null
    // a transport that failed is not the lease bound: never admitted again
    if (marks.has(SLOT_OVER_TIME) && (r === null || !r.ok) && res.code !== 255 && res.code !== 124) {
      note({ kind: 'slot-mark', mark: 'over-time', started: seen, code: res.code })
      const bound = `held a slot past ${i.opts.leaseMaxMin ?? LEASE_MAX_MIN} min`
      if (failedSaid) return { kind: 'red', target: t.name, why: `a test failed before the run ${bound}, and no whole report came back`, ms, fields: asked.fields, waitMs, ...ran() }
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
      const why =
        res.code === 125 ? (notReady === '' ? 'not ready' : `not ready: ${notReady}`) : res.code === 255 ? REASON.connectionFailed : res.code === 124 ? REASON.timedOut : `it ended with exit code ${res.code} before the run started`
      d.out(`dvitest: target "${t.name}" could not start the run (${why}) — ${next}`)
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
    if (!r.ok) return { kind: 'red', target: t.name, why: `${r.why}${lost === '' ? '' : `; ${lost}`}`, ms, fields: asked.fields, waitMs, ...ran() }
    if (lost !== '') return { kind: 'red', target: t.name, why: `${lost} (a report came back, and is not used)`, ms, fields: asked.fields, waitMs, ...ran() }
    if (res.code !== 0 && r.rc === 0) {
      return { kind: 'red', target: t.name, why: `the transport ended with exit code ${res.code}, and the run's own exit code was 0`, ms, fields: asked.fields, waitMs, ...ran() }
    }
    const other = fileSetProblem(i.top, i.expected, r.files)
    if (other !== null) return { kind: 'red', target: t.name, why: other, ms, fields: asked.fields, waitMs, ...ran() }
    const loaded = moduleProblem(r.top, r.modules)
    if (loaded !== null) return { kind: 'red', target: t.name, why: loaded, ms, fields: asked.fields, waitMs, ...ran() }
    return { kind: 'merged', target: t.name, blobDir: r.blobDir, rc: r.rc, ms, fields: asked.fields, waitMs, ...ran() }
  }
  if (!admitted && refused !== null) return { kind: 'refused', message: refused.refuse!, fields: refused.fields }
  return { kind: 'local', reason: 'no target could start the run' }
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
