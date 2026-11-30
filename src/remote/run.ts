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
import { ANSWER_MS, PARK_MS } from './health.js'
import { readResult } from './result.js'
import type { Fields } from '../queue/record.js'
import type { RemoteOptions, Target, Transport, TransportRun } from './types.js'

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
  /** Where the result is read into. */
  into: string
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
}

export type Outcome =
  | { kind: 'local'; reason: string }
  | { kind: 'refused'; message: string; fields: Fields }
  | { kind: 'merged'; target: string; blobDir: string; rc: number; ms: number; fields: Fields }
  | { kind: 'red'; target: string; why: string; ms: number; fields: Fields }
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
    let seen = false
    let tail = ''
    let notReady = ''
    const res = await tr.run({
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
          if (l.trim() === started) seen = true
          const m = /dvitest: target not ready: (.*)$/.exec(l)
          if (m) notReady = m[1]!
        }
        if (tail.trim() === started) seen = true
        d.stderr(chunk)
      },
    })
    if (d.signal.aborted) return { kind: 'stopped', target: t.name, ms: d.now() - t0 }
    if (!seen) {
      const why = res.code === 125 ? `not ready${notReady === '' ? '' : `: ${notReady}`}` : res.code === 255 ? 'the connection failed' : `it ended with exit code ${res.code} before the run started`
      d.out(`dvitest: target "${t.name}" could not start the run (${why}) — ${next}`)
      continue
    }
    // STARTED: whatever comes back is the result; no other target is tried
    const r = readResult(res.stdout, i.into, i.localVersion, i.top)
    const ms = d.now() - t0
    if (!r.ok) {
      let lost = ''
      if (res.code === 255) {
        // the connection was lost (the keepalive gave up on a target that stopped answering)
        d.park(t.name, d.now() + parkMs)
        lost = `; the connection to the target was lost — parked for ${mins(parkMs)}`
      } else if (res.code === 124) lost = '; the transport timed out'
      return { kind: 'red', target: t.name, why: `${r.why}${lost}`, ms, fields: asked.fields }
    }
    return { kind: 'merged', target: t.name, blobDir: r.blobDir, rc: r.rc, ms, fields: asked.fields }
  }
  if (!admitted && refused !== null) return { kind: 'refused', message: refused.refuse!, fields: refused.fields }
  return { kind: 'local', reason: 'no target could start the run' }
}
