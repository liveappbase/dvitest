// A target that does not answer is PARKED: left out of the pool for a while (10 minutes by
// default), so every run in that time does not wait for it again. The park list is one small JSON
// file in the user's cache folder, shared by every run of this user on this machine. A file that
// cannot be read or written parks nothing: health is an optimisation, never a gate.
//
// A TARGET IS PARKED BY ITS DESTINATION (`parkKey`), never by its name alone: a name is local to
// one project's config, and the park file is shared by every project, so project A's `box` must
// not park project B's `box` on another machine, nor a `box` whose host changed.
//
// A READER OUTSIDE A RUN (`targetStates`, the `./targets` export, `dvitest targets --json`) uses the
// same folder, key and expiry as the route, but reads the file itself: for it an unreadable park
// file is NOT "not parked". No file: nothing is parked; a file that cannot be read, is not JSON or
// is not an object: every target's park is "unknown". The route's own read is unchanged.
//
// THE LAST HEALTH CHECK (`health.json`, next to the park file, by the same key): a park ends after
// 10 minutes, and a target that keeps failing would read as "on" between parks. HEALTH IS WHETHER
// THE TARGET COULD TAKE A RUN, not how the run went. ONE CLASSIFIER, `healthOf`, decides for every
// outcome a check can have (`CheckOutcome`, a union TypeScript checks for completeness): record ok,
// record a failure with a fixed reason, or record nothing. Every place that checks a target (each
// slot broker read, at the route, in the wait and before an attempt; the attempt itself) reports
// its outcome through it, from what it does anyway (no probe is added). Ok only once the run
// started there (its `started` line). A busy slot, our own stop, and the project's own failure
// (an exit before `started`, the run's own end) record nothing. A failure keeps the time its series began
// (`since`) and a FIXED reason (REASON below), never the transport's text (which names hosts and
// addresses). A reader gets "unknown", never ok, for a missing or unreadable file or an entry it
// cannot show (a time outside the Date range too). Like a park, a file that cannot be written
// records nothing.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Target } from './types.js'

export const ANSWER_MS = 30_000
export const PARK_MS = 10 * 60_000

/** DVITEST_CACHE_DIR, else $XDG_CACHE_HOME/dvitest, else ~/.cache/dvitest. */
export function cacheDir(env: Record<string, string | undefined>): string {
  if (env.DVITEST_CACHE_DIR) return env.DVITEST_CACHE_DIR
  if (env.XDG_CACHE_HOME) return join(env.XDG_CACHE_HOME, 'dvitest')
  let home = env.HOME
  if (home === undefined || home === '') {
    try {
      home = homedir()
    } catch {
      home = ''
    }
  }
  return join(home, '.cache', 'dvitest')
}

const file = (dir: string) => join(dir, 'parked.json')
const healthFile = (dir: string) => join(dir, 'health.json')
const REASON_MAX = 120
/** The largest epoch ms a Date can hold. */
const DATE_MAX = 8.64e15

/** THE FIXED REASONS of a failure (with `no answer in N s`, noAnswer): no host, user or address. */
export const REASON = {
  checkFailed: 'the check failed',
  notReady: 'not ready',
  brokerSilent: 'the slot broker did not answer',
  transportFailed: 'the transport failed',
  timedOut: 'the transport timed out',
  connectionFailed: 'the connection failed',
  connectionLost: 'the connection was lost',
  brokerUnreadable: "the slot broker's answer cannot be read",
  oomBeforeStart: 'killed for memory before the run started',
  overTimeBeforeStart: 'held its slot past the bound before the run started',
  scopeUnstopped: "the run's scope could not be stopped",
} as const

/** Every outcome of a check of a target. A new kind does not compile until healthOf decides it. */
export type CheckOutcome =
  /** A slot broker's state read: free, busy (`off` too), no answer, an answer that cannot be read,
   *  a read we cut or stopped, or a transport that cannot ask one. */
  | { kind: 'broker-read'; answer: 'free' | 'busy' | 'silent' | 'unreadable' | 'stopped' | 'cannot-ask' }
  /** The probe before an attempt. */
  | { kind: 'probe'; answer: 'answered' | 'error' }
  | { kind: 'probe'; answer: 'no-answer'; ms: number }
  /** We stopped the attempt (Ctrl-C, a close). */
  | { kind: 'stopped' }
  /** The transport threw, before or after the target's `started` line. */
  | { kind: 'transport-threw'; started: boolean }
  /** The target's `started` line: it took the run. */
  | { kind: 'started' }
  /** The transport ended before `started`, with its exit code; `claim`: the slot broker's answer at
   *  the claim, when the script named one (busy, no answer, or one that cannot be read). */
  | { kind: 'not-started'; code: number; claim: 'busy' | 'silent' | 'unreadable' | null }
  /** A slot mark (killed for memory, the lease bound), before or after `started`, and the transport's code. */
  | { kind: 'slot-mark'; mark: 'oom' | 'over-time'; started: boolean; code: number }
  /** The run's scope could not be shown empty (the target is parked). */
  | { kind: 'scope-unstopped' }
  /** The transport ended after `started`, with its exit code. */
  | { kind: 'ended'; code: number }

/** What to record for one outcome: ok, a failure with a fixed reason, or nothing (null). */
export type HealthDecision = { ok: true } | { ok: false; reason: string } | null

/** A transport's own failure after `started`: the connection was lost (255) or it timed out (124);
 *  any other code is the run's own. */
const afterStart = (code: number): HealthDecision => (code === 255 ? { ok: false, reason: REASON.connectionLost } : code === 124 ? { ok: false, reason: REASON.timedOut } : null)

/** THE ONE CLASSIFIER: whether the target could take a run, for every outcome. */
export function healthOf(o: CheckOutcome): HealthDecision {
  switch (o.kind) {
    case 'broker-read':
      // the target's broker did not answer, or answered what cannot be read: it cannot take a run;
      // free and busy are answers, a read we cut is ours, and a transport that cannot ask is config
      return o.answer === 'silent' ? { ok: false, reason: REASON.brokerSilent } : o.answer === 'unreadable' ? { ok: false, reason: REASON.brokerUnreadable } : null
    case 'probe':
      return o.answer === 'answered' ? null : o.answer === 'no-answer' ? { ok: false, reason: noAnswer(o.ms) } : { ok: false, reason: REASON.checkFailed }
    case 'stopped':
      return null
    case 'transport-threw':
      // after `started` the target took the run: the throw is the run's (a client's) own
      return o.started ? null : { ok: false, reason: REASON.transportFailed }
    case 'started':
      return { ok: true }
    case 'not-started':
      if (o.code === 125) return o.claim === 'busy' ? null : { ok: false, reason: o.claim === 'silent' ? REASON.brokerSilent : o.claim === 'unreadable' ? REASON.brokerUnreadable : REASON.notReady }
      if (o.code === 255) return { ok: false, reason: REASON.connectionFailed }
      if (o.code === 124) return { ok: false, reason: REASON.timedOut }
      // any other exit before `started` is the project's own (a config that throws there): the file
      // is shared by every project
      return null
    case 'slot-mark':
      if (!o.started) return { ok: false, reason: o.mark === 'oom' ? REASON.oomBeforeStart : REASON.overTimeBeforeStart }
      return afterStart(o.code)
    case 'scope-unstopped':
      return { ok: false, reason: REASON.scopeUnstopped }
    case 'ended':
      return afterStart(o.code)
    default: {
      const none: never = o
      return none
    }
  }
}
export const noAnswer = (ms: number): string => `no answer in ${Math.round(ms / 1000)} s`
/** The script's not-ready line for a claim the slot broker refused as busy (script.ts): the target
 *  answered and has no free slot, so no failure is recorded (run.ts). */
export const BROKER_SAYS = 'the slot broker says'

/** Whether a failure's reason says the target did not answer at all (else it answered and could not
 *  take the run): for the words a reader shows. */
export function notAnswering(reason: string | undefined): boolean {
  return reason !== undefined && (/^no answer in \d+ s$/.test(reason) || reason === REASON.checkFailed || reason === REASON.connectionFailed || reason === REASON.connectionLost || reason === REASON.brokerSilent || reason === REASON.timedOut)
}

const inRange = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= DATE_MAX

/** The key a target is parked under: a hash of its destination: the transport, the host and the
 *  ssh words (a port, a user, a config file, a jump host). A transport object with no host is
 *  known only by its name and the target's name. */
export function parkKey(t: Target): string {
  const kind = typeof t.transport === 'object' ? `object:${t.transport.name}` : t.transport
  const id = t.host === undefined ? { kind, name: t.name } : { kind, host: t.host, ssh: t.ssh ?? ['ssh'] }
  return createHash('sha256').update(JSON.stringify(id)).digest('hex').slice(0, 24)
}

function read(dir: string): Record<string, number> {
  try {
    const v = JSON.parse(readFileSync(file(dir), 'utf8')) as unknown
    return v !== null && typeof v === 'object' ? (v as Record<string, number>) : {}
  } catch {
    return {}
  }
}

/** Until when the target of park key `key` is parked (epoch ms), or null when it is not. */
export function parkedUntil(dir: string, key: string, now: number): number | null {
  const until = read(dir)[key]
  return typeof until === 'number' && until > now ? until : null
}

export function park(dir: string, key: string, until: number): void {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const all = read(dir)
    all[key] = until
    const tmp = `${file(dir)}.${process.pid}`
    writeFileSync(tmp, `${JSON.stringify(all)}\n`, { mode: 0o600 })
    renameSync(tmp, file(dir))
  } catch {
    /* parks nothing */
  }
}

/** One target's last health check as kept: epoch ms; `since` and `reason` only for a failure. */
interface HealthEntry {
  ok: boolean
  at: number
  since?: number
  reason?: string
}

/** The health file as an object, or null when it is missing ('missing'), or cannot be read or is not
 *  a JSON object ('unknown'). */
function readHealth(dir: string): Record<string, unknown> | 'missing' | 'unknown' {
  try {
    const v = JSON.parse(readFileSync(healthFile(dir), 'utf8')) as unknown
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : 'unknown'
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unknown'
  }
}

/** An entry as written, or null when it is not one. */
function healthEntry(v: unknown): HealthEntry | null {
  if (v === null || typeof v !== 'object') return null
  const e = v as Record<string, unknown>
  if (typeof e.ok !== 'boolean' || !inRange(e.at)) return null
  if (e.ok) return { ok: true, at: e.at }
  if (!inRange(e.since)) return null
  return { ok: false, at: e.at, since: e.since, ...(typeof e.reason === 'string' && e.reason.length <= REASON_MAX ? { reason: e.reason } : {}) }
}

/** Record what a check of the target of key `key` found at `at` (epoch ms). A failure keeps the
 *  `since` of the failure before it. `reason` must be one of run.ts's fixed reasons. */
export function noteHealth(dir: string, key: string, ok: boolean, at: number, reason?: string): void {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const read = readHealth(dir)
    const all = typeof read === 'object' ? read : {}
    const prev = healthEntry(all[key])
    all[key] = ok ? { ok: true, at } : { ok: false, at, since: prev !== null && !prev.ok ? prev.since : at, ...(reason === undefined ? {} : { reason: reason.slice(0, REASON_MAX) }) }
    const tmp = `${healthFile(dir)}.${process.pid}`
    writeFileSync(tmp, `${JSON.stringify(all)}\n`, { mode: 0o600 })
    renameSync(tmp, healthFile(dir))
  } catch {
    /* records nothing */
  }
}

/** Record one outcome of a check of the target of key `key`, at `at`, as healthOf decides. */
export function recordHealth(dir: string, key: string, o: CheckOutcome, at: number): void {
  const h = healthOf(o)
  if (h !== null) noteHealth(dir, key, h.ok, at, h.ok ? undefined : h.reason)
}

/** A target's last health check for a reader: times as ISO strings; "unknown" when there is none
 *  that can be read. */
export type TargetHealth = { ok: true; at: string } | { ok: false; at: string; since: string; reason?: string } | 'unknown'

/** A target's state for a reader outside a run: `park` is null (not parked), until when it is
 *  parked (epoch ms), or "unknown" when the park file could not be read. */
export interface TargetState {
  name: string
  paused: boolean
  park: null | { until: number } | 'unknown'
  /** The last check a run made of it (a status read makes none). */
  health: TargetHealth
}

/** Each target's state, read from the park file of `env`'s cache folder at `now` (see above). */
export function targetStates(targets: readonly Target[], env: Record<string, string | undefined>, now: number = Date.now()): TargetState[] {
  const dir = cacheDir(env)
  let all: Record<string, unknown> | 'unknown'
  try {
    const v = JSON.parse(readFileSync(file(dir), 'utf8')) as unknown
    all = v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : 'unknown'
  } catch (e) {
    all = (e as NodeJS.ErrnoException).code === 'ENOENT' ? {} : 'unknown'
  }
  const checks = readHealth(dir)
  const iso = (ms: number) => new Date(ms).toISOString()
  const healthOf = (t: Target): TargetHealth => {
    const e = typeof checks === 'object' ? healthEntry(checks[parkKey(t)]) : null
    if (e === null) return 'unknown'
    return e.ok ? { ok: true, at: iso(e.at) } : { ok: false, at: iso(e.at), since: iso(e.since!), ...(e.reason === undefined ? {} : { reason: e.reason }) }
  }
  return targets.map((t) => {
    const health = healthOf(t)
    if (all === 'unknown') return { name: t.name, paused: t.paused === true, park: 'unknown' as const, health }
    const until = all[parkKey(t)]
    return { name: t.name, paused: t.paused === true, park: typeof until === 'number' && until > now ? { until } : null, health }
  })
}
