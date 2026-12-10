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
import { ANSWER_MS, PARK_MS } from './health.js'
import { moduleProblem } from './modules.js'
import { fileSetProblem, readResult, type RanFile } from './result.js'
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
  now: () => number
  /** Aborted on Ctrl-C. */
  signal: AbortSignal
  /** Makes the attempt's in-flight file (queue/inflight.ts); absent: `enterInFlight` below. */
  inFlight?: (dir: string, f: InFlight) => Promise<InFlightTicket | null>
}

export type Outcome =
  | { kind: 'local'; reason: string }
  | { kind: 'refused'; message: string; fields: Fields }
  | { kind: 'merged'; target: string; blobDir: string; rc: number; ms: number; fields: Fields; waitMs?: number }
  | { kind: 'red'; target: string; why: string; ms: number; fields: Fields; waitMs?: number }
  | { kind: 'stopped'; target: string; ms: number }

class NoAnswer extends Error {}

/** The probe, bounded: a probe that has not answered after `ms` is aborted and counts as none. */
async function answers(tr: Transport, t: Target, ms: number, outer: AbortSignal): Promise<string | null> {
  const ctl = new AbortController()
  const onAbort = () => ctl.abort()
  outer.addEventListener('abort', onAbort, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      tr.probe(t, { answerMs: ms, signal: ctl.signal }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new NoAnswer(`no answer in ${Math.round(ms / 1000)} s`)), ms)
      }),
    ])
    return null
  } catch (e) {
    return e instanceof Error ? e.message.split('\n')[0]! : String(e)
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
  const started = `dvitest: started ${i.run}`
  let refused: Asked | null = null
  let admitted = false
  for (let k = 0; k < i.targets.length; k++) {
    const t = i.targets[k]!
    const next = k + 1 < i.targets.length ? `trying "${i.targets[k + 1]!.name}"` : 'running here'
    if (d.isParked(t.name)) {
      d.out(`dvitest: target "${t.name}" is parked (it did not answer lately) — ${next}`)
      continue
    }
    // THE POLICY FIRST, for this target: a refusal skips it, and nothing is sent to it
    const asked = await d.ask(t)
    if (d.signal.aborted) return { kind: 'stopped', target: t.name, ms: d.now() - t0 }
    if (asked.refuse !== undefined) {
      refused = asked
      d.out(`dvitest: the policy refuses target "${t.name}" (${asked.refuse}) — ${k + 1 < i.targets.length ? `asking for "${i.targets[k + 1]!.name}"` : 'no target is left'}`)
      continue
    }
    admitted = true
    const tr = d.transportFor(t)
    const silent = await answers(tr, t, answerMs, d.signal)
    if (d.signal.aborted) return { kind: 'stopped', target: t.name, ms: d.now() - t0 }
    if (silent !== null) {
      d.park(t.name, d.now() + parkMs)
      d.out(`dvitest: target "${t.name}" did not answer (${silent}) — parked for ${mins(parkMs)}, ${next}`)
      continue
    }
    // THE ATTEMPT IN FLIGHT, for a status reader (queue/inflight.ts): a file that cannot be made is
    // no file, never a change to the run
    const flying = i.queueDir ? await (d.inFlight ?? enterInFlight)(i.queueDir, { runId: i.run, target: t.name, since: d.now(), files: i.expected.length }) : null
    let seen = false
    // THE WAIT ON THE TARGET: from the hand-off to the transport to the target's `started` line
    // (the send, the install and the wait in the target's queue)
    const handed = d.now()
    let waitMs: number | undefined
    const see = () => {
      if (!seen) waitMs = d.now() - handed
      seen = true
    }
    let tail = ''
    let notReady = ''
    let res: TransportResult
    try {
      // Ctrl-C while the file was made: no transport call
      if (d.signal.aborted) return { kind: 'stopped', target: t.name, ms: d.now() - t0 }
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
          // the line can come in two chunks: keep the last partial line
          const text = tail + chunk.toString('utf8')
          const lines = text.split('\n')
          tail = lines.pop() ?? ''
          for (const l of lines) {
            if (l.trim() === started) see()
            const m = /dvitest: target not ready: (.*)$/.exec(l)
            if (m) notReady = m[1]!
          }
          if (tail.trim() === started) see()
          d.stderr(chunk)
        },
      })
    } catch (e) {
      // A TRANSPORT THAT FAILS (throws) is classified as any other failure: before the start the
      // run moves, after it the run is RED and names the target; never a retry after the start
      if (d.signal.aborted) return { kind: 'stopped', target: t.name, ms: d.now() - t0 }
      const msg = e instanceof Error ? e.message.split('\n')[0]! : String(e)
      if (!seen) {
        d.out(`dvitest: target "${t.name}" could not start the run (the transport failed: ${msg}) — ${next}`)
        continue
      }
      return { kind: 'red', target: t.name, why: `the transport failed after the run started: ${msg}`, ms: d.now() - t0, fields: asked.fields, waitMs }
    } finally {
      flying?.leave()
    }
    if (d.signal.aborted) return { kind: 'stopped', target: t.name, ms: d.now() - t0 }
    if (!seen) {
      const why = res.code === 125 ? `not ready${notReady === '' ? '' : `: ${notReady}`}` : res.code === 255 ? 'the connection failed' : `it ended with exit code ${res.code} before the run started`
      d.out(`dvitest: target "${t.name}" could not start the run (${why}) — ${next}`)
      continue
    }
    // STARTED: whatever comes back is the result; no other target is tried
    const r = readResult(res.stdout, i.into, i.localVersion, i.top, i.run)
    const ms = d.now() - t0
    // THE TRANSPORT'S OWN STATUS counts, also when a whole report came back: a connection that
    // failed (255: the keepalive gave up on a target that stopped answering; the target is parked)
    // or a transport that timed out (124) is RED; so is any other non-zero status of a run whose
    // own exit code is 0
    let lost = ''
    if (res.code === 255) {
      d.park(t.name, d.now() + parkMs)
      lost = `the connection to the target was lost — parked for ${mins(parkMs)}`
    } else if (res.code === 124) lost = 'the transport timed out'
    if (!r.ok) return { kind: 'red', target: t.name, why: `${r.why}${lost === '' ? '' : `; ${lost}`}`, ms, fields: asked.fields, waitMs }
    if (lost !== '') return { kind: 'red', target: t.name, why: `${lost} (a report came back, and is not used)`, ms, fields: asked.fields, waitMs }
    if (res.code !== 0 && r.rc === 0) {
      return { kind: 'red', target: t.name, why: `the transport ended with exit code ${res.code}, and the run's own exit code was 0`, ms, fields: asked.fields, waitMs }
    }
    const other = fileSetProblem(i.top, i.expected, r.files)
    if (other !== null) return { kind: 'red', target: t.name, why: other, ms, fields: asked.fields, waitMs }
    const loaded = moduleProblem(r.top, r.modules)
    if (loaded !== null) return { kind: 'red', target: t.name, why: loaded, ms, fields: asked.fields, waitMs }
    return { kind: 'merged', target: t.name, blobDir: r.blobDir, rc: r.rc, ms, fields: asked.fields, waitMs }
  }
  if (!admitted && refused !== null) return { kind: 'refused', message: refused.refuse!, fields: refused.fields }
  return { kind: 'local', reason: 'no target could start the run' }
}
