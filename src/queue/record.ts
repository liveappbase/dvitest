// The two journals, so "did the queue help?" has an answer from data, not from how the machine
// felt: `admits.jsonl` (one line per admission: when, how long it WAITED, which slot) and
// `holds.jsonl` (one line per slot given back: how long it was HELD). A hold row's `admitted` is
// the admission row's own `ts`, byte for byte, so a reader joins the two exactly.
//
// Bounds: machine-local, append-only, nothing outside the queue folder, no credentials. Writing
// can NEVER fail an admission or a release: a queue that cannot journal must still admit.
//
// A KILLED run (SIGKILL, a crash) gives nothing back by hand (the kernel frees its lock), so it
// writes NO hold row. A reader sees an admission with no hold row: its hold time is UNKNOWN, not
// zero. A bypass, an inherited run and a refused run held no slot and write no hold row either.
//
// A RUN OF NO TEST FILE runs nothing: it takes no slot and writes ONE row, `unqueued: true`,
// `specs: 0`.
//
// A WATCH RUN is not queued and holds no slot. It writes ONE admits.jsonl row when it ends,
// `watch: true, unqueued: true`, with its file count (`specs`) and how long it ran (`durationS`),
// so the machine time of watch runs can be added up, and `policy: "skipped"`: a watch run never
// asks the policy, so it is never refused. A watch run that was killed writes no row.
//
// A REMOTE RUN (it went to a target) took no slot HERE: its slot was in the target's own queue. It
// writes ONE row, `remote: <target>`, with its file count, the project's annotate fields and
// `resultS` (from the route decision to the result here), and no hold row.
//
// THE RUN FACTS (how the run ended, a target's own run time) go in ONE nested object, `dvitest`, on
// the rows that have them: `{ ..., "dvitest": { "result": "failed", "targetRunS": 61.2 } }`. An
// annotate field is a plain value (`Fields`), never an object, so no annotate field can forge it; on
// a row that carries the object, an annotate field named `dvitest` is dropped, and on any other row
// it is kept when it is a plain value (an object, which only a JavaScript caller can give, is
// dropped). A missing object, or a missing fact in it, means UNKNOWN: an older dvitest writes none.
// So a READER's `dvitest` is the facts when it is an object, and a user's plain value otherwise.
// The per-file facts (`files`, `errorFiles`, `errorFilesMore`) come in as NAMES and runFacts, the
// one builder of the object, checks each again (isProjectName) and applies the cut: no caller of
// the public release can write a path outside the project.
//
// THE LIMIT FACTS (a target's `maxInFlight`, remote/run.ts) go in the same object: on the row of a
// send to a limited target `maxInFlight`, `inFlightAtSend` (the live tickets counted before its own),
// `sentAt` and `leftAt` (epoch ms: its ticket's write and its release); on every row of a run whose
// route or wait picked a limited target, `limitPick`; and `limitNotes`, every distinct
// `{ target, why, at }` the run saw (why: full, unreadable, lock, no-ticket; at: route, wait,
// dispatch). limitFacts checks each again.
//
// ONE ROW BUILDER. Every admission row (an admission, a bypass, an inherited run, a refusal) is
// built by recordAdmit below, so the readers of the journal see one shape. A refusal is a row
// with `refused: true` and the policy's message in `refusal`: a refused run did not run.
// (This module loads no native code, so a run whose queue cannot load can still journal.)
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { loadavg } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import type { SlotKind } from './lock.js'

/** Extra journal fields a caller adds (dvitest's `annotate`): plain values only. */
export type Fields = Record<string, string | number | boolean | null>

/** How a run ended. `error` (a remote run only): RED with no usable report (`remoteFailed` says why). */
export type RunResult = 'passed' | 'failed' | 'interrupted' | 'error'

const RESULTS: readonly string[] = ['passed', 'failed', 'interrupted', 'error'] satisfies RunResult[]

/** Is `v` one of the run results? */
export const isRunResult = (v: unknown): v is RunResult => typeof v === 'string' && RESULTS.includes(v)

/** Vitest's own state of a test file at the run end (`queued`: never started, or held while its
 *  import was not finished; `pending`: collected, no result), or `mixed` for a file that has two
 *  different states in the runs of one row. */
export type FileState = 'passed' | 'failed' | 'skipped' | 'pending' | 'queued' | 'mixed'

const FILE_STATES: readonly string[] = ['passed', 'failed', 'skipped', 'pending', 'queued', 'mixed'] satisfies FileState[]

/** Is `v` one of the file states? */
export const isFileState = (v: unknown): v is FileState => typeof v === 'string' && FILE_STATES.includes(v)

/** At most this many test files are named on a row (`files`, `errorFiles`). */
export const MAX_FILES = 20
/** A file name is at most this many UTF-8 bytes. */
export const MAX_NAME_BYTES = 1024

/** Is `name` a canonical path inside the project (relative to its vitest root, `/` separators): every
 *  part non-empty and not `.` or `..`, no backslash, no NUL, no drive prefix, no leading or trailing
 *  `/`, at most MAX_NAME_BYTES? Nothing outside the project can be written as one. */
export function isProjectName(name: unknown): name is string {
  if (typeof name !== 'string' || name === '') return false
  if (name.includes('\\') || name.includes('\0') || /^[A-Za-z]:/.test(name)) return false
  if (Buffer.byteLength(name, 'utf8') > MAX_NAME_BYTES) return false
  return name.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
}

/** The run facts of a journal row, in its `dvitest` object. A missing fact is unknown. */
export interface RunFacts {
  result?: RunResult
  /** A remote run's own time on its target, in seconds to one decimal (monotonic, this machine). */
  targetRunS?: number
  /** Each test file of the run, by its path from the vitest root, and vitest's state for it at the
   *  run end. Only when every file of the run could be named, and at most MAX_FILES of them. */
  files?: Record<string, FileState>
  /** The files of the run that an unhandled error names (vitest's `VITEST_TEST_PATH`), sorted, at
   *  most MAX_FILES. */
  errorFiles?: string[]
  /** How many unhandled errors name no file of the run (or one past the MAX_FILES cut). */
  errorFilesMore?: number
  /** A send to a limited target: its limit, and the live tickets counted before its own. */
  maxInFlight?: number
  inFlightAtSend?: number
  /** A send to a limited target: when its ticket was written and released (epoch ms). */
  sentAt?: number
  leftAt?: number
  /** The limited target the route or the wait picked for the run. */
  limitPick?: string
  /** Each distinct reason the run found a limited target full, and where. */
  limitNotes?: LimitNote[]
}

/** Why a limited target took no run, and where that was seen. */
export type LimitWhy = 'full' | 'unreadable' | 'lock' | 'no-ticket'
export type LimitAt = 'route' | 'wait' | 'dispatch'
export interface LimitNote {
  target: string
  why: LimitWhy
  at: LimitAt
}

/** The limit facts a row is given (limitFacts checks each). */
export interface LimitFacts {
  maxInFlight?: number
  inFlightAtSend?: number
  sentAt?: number
  leftAt?: number
  limitPick?: string
  limitNotes?: readonly LimitNote[]
}

/** THE ONE BOUND OF A LIMIT (`maxInFlight`): an integer from 1 to MAX_IN_FLIGHT. The config check,
 *  the route and the journal all ask this, so every limit that applies is on its send's row. */
export const MAX_IN_FLIGHT = 1000
export const isLimit = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= MAX_IN_FLIGHT

const WHYS: readonly string[] = ['full', 'unreadable', 'lock', 'no-ticket'] satisfies LimitWhy[]
const ATS: readonly string[] = ['route', 'wait', 'dispatch'] satisfies LimitAt[]
const TARGET = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const count = (v: unknown, min: number): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= min
const targetName = (v: unknown): v is string => typeof v === 'string' && v.length <= 255 && TARGET.test(v)

/** The limit facts as written: each a count, a time or a target name that holds; the notes that hold,
 *  once each, in the order seen. Undefined when none is. */
export function limitFacts(p: unknown): Partial<RunFacts> | undefined {
  if (p === null || typeof p !== 'object') return undefined
  const l = p as Record<string, unknown>
  const notes: LimitNote[] = []
  const seen = new Set<string>()
  if (Array.isArray(l.limitNotes)) {
    for (const n of l.limitNotes as unknown[]) {
      if (n === null || typeof n !== 'object') continue
      const { target, why, at } = n as Record<string, unknown>
      if (!targetName(target) || typeof why !== 'string' || !WHYS.includes(why) || typeof at !== 'string' || !ATS.includes(at)) continue
      const key = `${target}\0${why}\0${at}`
      if (seen.has(key)) continue
      seen.add(key)
      notes.push({ target, why: why as LimitWhy, at: at as LimitAt })
    }
  }
  const f: Partial<RunFacts> = {
    ...(isLimit(l.maxInFlight) ? { maxInFlight: l.maxInFlight } : {}),
    ...(count(l.inFlightAtSend, 0) ? { inFlightAtSend: l.inFlightAtSend } : {}),
    ...(count(l.sentAt, 0) ? { sentAt: l.sentAt } : {}),
    ...(count(l.leftAt, 0) ? { leftAt: l.leftAt } : {}),
    ...(targetName(l.limitPick) ? { limitPick: l.limitPick } : {}),
    ...(notes.length > 0 ? { limitNotes: notes } : {}),
  }
  return Object.keys(f).length === 0 ? undefined : f
}

/** The run facts and the limit facts of one row, in one object; undefined when neither has any. */
export function joinFacts(run: RunFacts | undefined, limit: Partial<RunFacts> | undefined): RunFacts | undefined {
  if (run === undefined && limit === undefined) return undefined
  return { ...run, ...limit }
}

/** The per-file facts a release or a remote row is given (names, never paths: each is checked). */
export interface FileFacts {
  files?: Record<string, FileState>
  errorFiles?: string[]
  errorFilesMore?: number
}

/** `files` as written: a plain object of at most MAX_FILES canonical names, each a file state, its
 *  keys sorted; undefined when any of that does not hold (never a part of the map). */
function filesFact(v: unknown): Record<string, FileState> | undefined {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return undefined
  const entries = Object.entries(v as Record<string, unknown>)
  if (entries.length === 0 || entries.length > MAX_FILES) return undefined
  if (!entries.every(([k, s]) => isProjectName(k) && isFileState(s))) return undefined
  return Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) as Record<string, FileState>
}

/** `errorFiles` and `errorFilesMore` as written: the canonical names, sorted and cut to MAX_FILES;
 *  every other entry, and every name past the cut, counted in `errorFilesMore` (a positive safe
 *  integer given is added; anything else given there is not). */
function errorFacts(names: unknown, more: unknown): { errorFiles?: string[]; errorFilesMore?: number } {
  let count = typeof more === 'number' && Number.isSafeInteger(more) && more > 0 ? more : 0
  const good = new Set<string>()
  if (Array.isArray(names)) {
    for (const n of names) {
      if (isProjectName(n)) good.add(n)
      else count += 1
    }
  }
  const sorted = [...good].sort()
  count += Math.max(0, sorted.length - MAX_FILES)
  const kept = sorted.slice(0, MAX_FILES)
  return { ...(kept.length > 0 ? { errorFiles: kept } : {}), ...(count > 0 ? { errorFilesMore: Math.min(count, Number.MAX_SAFE_INTEGER) } : {}) }
}

/** The facts as written: only a known result, a finite run time >= 0 and file facts that hold
 *  (files and errorFacts above); undefined when none is. */
export function runFacts(p: { result?: unknown; runMs?: unknown; files?: unknown; errorFiles?: unknown; errorFilesMore?: unknown }): RunFacts | undefined {
  // AN `error` ROW HAS NO FILE FACTS: it had no usable report, so nothing per file is known
  const noFiles = p.result === 'error'
  const files = noFiles ? undefined : filesFact(p.files)
  const f: RunFacts = {
    ...(isRunResult(p.result) ? { result: p.result } : {}),
    ...(typeof p.runMs === 'number' && Number.isFinite(p.runMs) && p.runMs >= 0 ? { targetRunS: Math.round(p.runMs / 100) / 10 } : {}),
    ...(files === undefined ? {} : { files }),
    ...(noFiles ? {} : errorFacts(p.errorFiles, p.errorFilesMore)),
  }
  return Object.keys(f).length === 0 ? undefined : f
}

export interface AdmitRecord {
  ts: string
  waitedS: number
  budget: number
  /** The 1-minute load at admission; NaN (JSON null) when it could not be read. */
  load1: number
  kind: string
  bypassed: boolean
  /** Which tree the run came from: a folder NAME, never a path. */
  tree?: string
  pid?: number
  /** Present only on a run that waited past the bound and took the overflow slot. */
  forced?: 'wait'
  slot?: SlotKind
  /** How many test files the run had (the specs vitest resolved). */
  specs?: number
  /** Present only when the admission came after a globalSetup or a worker had already started. */
  late?: true
  /** Present only on a run its policy refused: the run did not run, and held no slot. */
  refused?: true
  /** The policy's message, on a refused run. */
  refusal?: string
  /** Present on a watch run's row. (An earlier build also wrote it on a refused watch run's row.) */
  watch?: true
  /** Present on a watch run's row and on a run of no test file: it took no slot. */
  unqueued?: true
  /** On a watch run's row: how long it ran, in seconds to one decimal. */
  durationS?: number
  /** On a remote run's row: the target it ran on. It took no slot here. */
  remote?: string
  /** On a remote run's row: from the route decision to the result here, in seconds to one decimal. */
  resultS?: number
  /** On a remote run's row: vitest ran the run here too (it ignored the redirect into the merge). */
  redirectFailed?: true
  /** On a remote run's row: why the result was not whole (the run was RED). */
  remoteFailed?: string
  /** On a remote run's row: from the hand-off to the target to the run's start there (the send,
   *  the install and the wait in the target's queue), in seconds to one decimal. */
  targetWaitS?: number
  /** What sent the run, or failed it, when a route rule decided: `preferFiles` (a big run went to a
   *  quiet preferred target), `neverLocal: <reason>` (the run never runs here). */
  routedBy?: string
  /** On a remote run's row: how it ended, and its own time on the target (absent: unknown). On a
   *  row with no facts, an annotate field of that name (a plain value): an object is the facts. */
  dvitest?: RunFacts | Fields[string]
  [extra: string]: unknown
}

export interface HoldRecord {
  /** When the slot was given back. */
  ts: string
  /** The admission row's own `ts`: the join key. */
  admitted: string
  /** Seconds between the two, to one decimal. */
  heldS: number
  kind: string
  tree: string
  pid: number
  /** The 1-minute load at release; NaN (JSON null) when it could not be read. */
  load1: number
  slot?: SlotKind
  specs?: number
  /** How the runs of the hold ended (absent: unknown). On a row with no facts, an annotate field
   *  of that name (a plain value): an object is the facts. */
  dvitest?: RunFacts | Fields[string]
  [extra: string]: unknown
}

const admitsFile = (dir: string): string => join(dir, 'admits.jsonl')
const holdsFile = (dir: string): string => join(dir, 'holds.jsonl')

/** The one construction every journal write goes through. True when the row landed. */
function append(file: string, dir: string, r: AdmitRecord | HoldRecord): boolean {
  // NEVER A RELATIVE PATH: a relative queue folder would give every working directory its own
  // private journal, mistaken for the machine-wide one.
  if (!isAbsolute(dir)) return false
  try {
    mkdirSync(dir, { recursive: true })
    appendFileSync(file, `${JSON.stringify(r)}\n`)
    return true
  } catch {
    /* never fails the admission, or the release, it describes */
    return false
  }
}

/** Which tree this run came from, as a folder NAME, never a path: the nearest folder with a
 *  `.git`, else the working directory's own name. */
export function treeName(cwd: string): string {
  let d = cwd
  for (let up = 0; up < 40; up++) {
    if (existsSync(join(d, '.git'))) return basename(d)
    const parent = dirname(d)
    if (parent === d) break
    d = parent
  }
  return basename(cwd)
}

/** The journal's own fields. A caller's extra field of the same name is dropped, never written
 *  over one of these: the readers of the journal key on them. */
const RESERVED = new Set(['ts', 'waitedS', 'budget', 'load1', 'kind', 'bypassed', 'tree', 'pid', 'forced', 'slot', 'admitted', 'heldS', 'refused', 'refusal', 'watch', 'unqueued', 'durationS', 'remote', 'resultS', 'redirectFailed', 'remoteFailed', 'targetWaitS', 'routedBy'])

/** A caller's extra fields, without the journal's own. */
export function extraFields(fields: Fields | undefined): Fields {
  if (fields === undefined) return {}
  return Object.fromEntries(Object.entries(fields).filter(([k]) => !RESERVED.has(k)))
}

/** A row's extra fields and its run facts: on a row with facts, `dvitest` is the facts (a caller's
 *  field of that name is dropped); on any other row the caller's field is kept when it is a plain
 *  value (an object, which only a JavaScript caller can give, is dropped: it is never facts). */
export function withFacts(extra: Fields, facts: RunFacts | undefined): Record<string, unknown> {
  const { dvitest: given, ...rest } = extra
  if (facts !== undefined) return { ...rest, dvitest: facts }
  return given !== null && typeof given === 'object' ? rest : extra
}

/** What one admission row says; recordAdmit adds the time, the tree and the pid. */
export interface AdmitParts {
  budget: number
  kind: string
  bypassed: boolean
  /** When the row is written (epoch ms). Default: now. */
  at?: number
  /** How long the run waited. Default: 0. */
  waitedMs?: number
  /** The 1-minute load. Default: read now (NaN when it cannot be read). */
  load1?: number
  slot?: SlotKind
  forced?: 'wait'
  /** The policy's message: the run was REFUSED, did not run and held no slot. */
  refused?: string
  /** A watch run, with how long it ran: it ran unqueued. */
  watch?: { durationMs: number }
  /** The run took no slot because it had nothing to run (no test file): `unqueued: true`. */
  unqueued?: true
  /** The run went to a target: it took no slot here, and its time is submit to result. */
  /** `result`: how it ended; `runMs`: its own run time on the target (both in `dvitest`). */
  /** `files`, `errorFiles`, `errorFilesMore`: the merge's per-file facts (names, checked again). */
  remote?: { target: string; resultMs: number; redirectFailed?: boolean; failed?: string; waitMs?: number; result?: RunResult; runMs?: number } & FileFacts
  /** The route rule that sent the run, or failed it (`routedBy`). */
  routedBy?: string
  /** The limit facts of the run (in `dvitest`; each checked again by limitFacts). */
  limit?: LimitFacts
  /** Extra fields (annotate, the spec count, `late`); a field of the journal's own is dropped. */
  fields?: Fields
}

/**
 * THE one admission row builder: every row of admits.jsonl is written here. Returns the row's
 * `ts` and time, so a hold row can join on it, and whether the row landed (`written`: false when
 * the append failed or `dir` is relative, and then no row carries that `ts`). Never throws.
 */
export function recordAdmit(dir: string, p: AdmitParts): { ts: string; at: number; written: boolean } {
  const at = p.at ?? Date.now()
  let ts: string
  // a time that is not one (NaN) has no ISO form: no row
  try {
    ts = new Date(at).toISOString()
  } catch {
    return { ts: '', at, written: false }
  }
  let load1 = p.load1
  if (load1 === undefined) {
    try {
      load1 = loadavg()[0] ?? Number.NaN
    } catch {
      load1 = Number.NaN
    }
  }
  let tree = ''
  try {
    tree = treeName(process.cwd())
  } catch {
    /* a working directory that is gone: no tree name */
  }
  let r: AdmitRecord
  // a caller's part that cannot be read (a getter that throws) writes no row
  try {
    r = {
      ts,
      waitedS: Math.round((p.waitedMs ?? 0) / 1000),
      budget: p.budget,
      load1,
      kind: p.kind,
      bypassed: p.bypassed,
      tree,
      pid: process.pid,
      ...(p.slot === undefined ? {} : { slot: p.slot }),
      ...(p.forced === undefined ? {} : { forced: p.forced }),
      ...(p.refused === undefined ? {} : { refused: true as const, refusal: p.refused }),
      ...(p.watch === undefined ? {} : { watch: true as const }),
      ...(p.unqueued === true ? { unqueued: true as const } : {}),
      ...(p.watch?.durationMs === undefined ? {} : { unqueued: true as const, durationS: Math.round(p.watch.durationMs / 100) / 10 }),
      ...(p.remote === undefined
        ? {}
        : {
            remote: p.remote.target,
            resultS: Math.round(p.remote.resultMs / 100) / 10,
            ...(p.remote.redirectFailed === true ? { redirectFailed: true as const } : {}),
            ...(p.remote.failed === undefined ? {} : { remoteFailed: p.remote.failed }),
            ...(p.remote.waitMs === undefined ? {} : { targetWaitS: Math.round(p.remote.waitMs / 100) / 10 }),
          }),
      ...(p.routedBy === undefined ? {} : { routedBy: p.routedBy }),
      ...withFacts(extraFields(p.fields), joinFacts(p.remote === undefined ? undefined : runFacts(p.remote), limitFacts(p.limit))),
    }
  } catch {
    return { ts, at, written: false }
  }
  const written = append(admitsFile(dir), dir, r)
  return { ts, at, written }
}

/** Called by a release, AFTER the slot is given back. Never throws. The row's `dvitest` facts, when
 *  it carries an object, are checked again by runFacts (an exported writer is a public boundary). */
export function recordHold(dir: string, r: HoldRecord): void {
  let row: HoldRecord
  try {
    row = checkedFacts(r)
  } catch {
    // a caller's row that cannot be read (a getter that throws) is not written
    return
  }
  append(holdsFile(dir), dir, row)
}

/** A row with its `dvitest` object rebuilt by runFacts (no facts left: no `dvitest`); a row whose
 *  `dvitest` is not an object (an annotate value) as it is. */
function checkedFacts(r: HoldRecord): HoldRecord {
  const d = r.dvitest
  if (d === null || typeof d !== 'object') return r
  const { dvitest: _given, ...rest } = r
  const f = d as Record<string, unknown>
  const runMs = typeof f.targetRunS === 'number' ? f.targetRunS * 1000 : undefined
  const facts = runFacts({ result: f.result, runMs, files: f.files, errorFiles: f.errorFiles, errorFilesMore: f.errorFilesMore })
  return facts === undefined ? rest : { ...rest, dvitest: facts }
}

/**
 * Journal a run that took no slot because an ancestor holds one (DVITEST_QUEUE_HELD or
 * DVITEST_CHILD). It prints nothing, but it is COUNTED: otherwise the marker, set by hand, would
 * be a silent way out of the queue. Not a bypass: a bypass is the queue failing, and this is the
 * queue working.
 */
export function recordInherited(dir: string, budget: number, kind: string, fields: Fields = {}): void {
  recordAdmit(dir, { budget, kind: `${kind}:inherited`, bypassed: false, fields })
}

/**
 * Journal a run that resolved NO test file (`--changed` with nothing changed, `related` with
 * nothing related, `--passWithNoTests`): it runs nothing, so it took no slot and waited for none.
 * ONE row, `unqueued: true` with `specs: 0`, and no hold row.
 */
export function recordNoFiles(dir: string, budget: number, kind: string, fields: Fields = {}, limit?: LimitFacts): void {
  recordAdmit(dir, { budget, kind, bypassed: false, unqueued: true, fields: { ...fields, specs: 0 }, ...(limit === undefined ? {} : { limit }) })
}

/**
 * Journal a run its policy refused: ONE row, `refused: true` with the message, and no hold row
 * (it held no slot). `inherited` keeps the kind of a nested run.
 */
export function recordRefused(dir: string, budget: number, kind: string, message: string, fields: Fields = {}, inherited = false, limit?: LimitFacts): void {
  recordAdmit(dir, { budget, kind: inherited ? `${kind}:inherited` : kind, bypassed: false, refused: message, fields, ...(limit === undefined ? {} : { limit }) })
}

/**
 * Journal a watch run when it ends: ONE row, `watch: true, unqueued: true`, timed from `at` (when
 * it started), with how long it ran. It held no slot, so it has no hold row.
 */
export function recordWatch(dir: string, budget: number, kind: string, at: number, durationMs: number, fields: Fields = {}): void {
  recordAdmit(dir, { budget, kind, bypassed: false, at, watch: { durationMs }, fields })
}

function readRows<T extends { ts: string }>(file: string, sinceMs: number): T[] {
  let raw = ''
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return []
  }
  const out: T[] = []
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue
    try {
      const r = JSON.parse(line) as T
      if (Date.parse(r.ts) >= sinceMs) out.push(r)
    } catch {
      // a torn line from a concurrent append is skipped, not fatal
    }
  }
  return out
}

export function readAdmits(dir: string, sinceMs: number): AdmitRecord[] {
  return readRows<AdmitRecord>(admitsFile(dir), sinceMs)
}

export function readHolds(dir: string, sinceMs: number): HoldRecord[] {
  return readRows<HoldRecord>(holdsFile(dir), sinceMs)
}

/** Why the admission journal cannot be read, or null when it can (a missing file can). */
function admitsUnreadable(dir: string): string | null {
  try {
    readFileSync(admitsFile(dir), 'utf8')
    return null
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    return code === undefined || code === 'ENOENT' ? null : code
  }
}

const pct = (xs: number[], p: number): number => {
  if (xs.length === 0) return 0
  const s = xs.toSorted((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0
}

/**
 * The last 24 hours of waits, for `dvitest status`.
 *
 * A BYPASS, an INHERITED run, a REFUSED run, a WATCH run and a run of NO test file are not admissions: each has `waitedS: 0` by construction, and
 * counting them would show healthy zero waits for runs that never entered the queue. They are
 * counted on lines of their own, because a queue quietly decaying to nothing is the failure this
 * journal exists to show.
 */
export function statsReport(dir: string, nowMs: number = Date.now()): string {
  const all = readAdmits(dir, nowMs - 24 * 3600_000)
  const refused = all.filter((r) => r.refused === true)
  // a watch run took no slot and waited for none: it is counted on a line of its own
  const watched = all.filter((r) => r.refused !== true && r.watch === true)
  // a run of no test file took no slot either
  const noFiles = all.filter((r) => r.refused !== true && r.watch !== true && r.unqueued === true)
  // a remote run took its slot on the target, none here
  const remote = all.filter((r) => r.refused !== true && r.remote !== undefined)
  const ran = all.filter((r) => r.refused !== true && r.watch !== true && r.unqueued !== true && r.remote === undefined)
  const bypassed = ran.filter((r) => r.bypassed)
  const inherited = ran.filter((r) => !r.bypassed && String(r.kind).includes('inherited'))
  const rows = ran.filter((r) => !r.bypassed && !String(r.kind).includes('inherited'))
  const bypassLine = `bypassed: ${bypassed.length}${bypassed.length > 0 ? '  (the queue could not be used; these took no slot)' : ''}`
  const inheritedLine = inherited.length > 0 ? `inherited: ${inherited.length}  (an ancestor held the slot; these took none of their own)` : null
  const refusedLine = refused.length > 0 ? `refused:  ${refused.length}  (a policy refused these; they did not run)` : null
  const watchS = Math.round(watched.reduce((t, r) => t + (typeof r.durationS === 'number' ? r.durationS : 0), 0))
  const watchLine = watched.length > 0 ? `watch:    ${watched.length} run${watched.length === 1 ? '' : 's'}, ${watchS}s  (not queued; at most 2 workers each)` : null
  const noFilesLine = noFiles.length > 0 ? `no files: ${noFiles.length}  (ran no test file; took no slot)` : null
  const remoteLine = remote.length > 0 ? `remote:   ${remote.length} run${remote.length === 1 ? '' : 's'} on targets  (each took a slot on its target, none here)` : null
  if (rows.length === 0) {
    const unreadable = admitsUnreadable(dir)
    if (unreadable !== null) return `last 24h: the admission journal cannot be read (${unreadable}); this is NOT "no admissions"`
    if (all.length === 0) return 'last 24h: no admissions recorded yet'
    return ['last 24h: no run took a slot of its own', ...(remoteLine === null ? [] : [remoteLine]), ...(watchLine === null ? [] : [watchLine]), ...(noFilesLine === null ? [] : [noFilesLine]), ...(inheritedLine === null ? [] : [inheritedLine]), ...(refusedLine === null ? [] : [refusedLine]), bypassLine].join('\n')
  }
  const waits = rows.map((r) => r.waitedS)
  const waited = rows.filter((r) => r.waitedS > 0).length
  const kinds = (['normal', 'fast', 'overflow'] as const)
    .map((k) => [k, rows.filter((r) => r.slot === k).length] as const)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${k} ${n}`)
    .join('  ')
  // FORCED admissions are the signal to watch: a waiter aged out onto the overflow slot, which
  // means something held a slot for longer than the bound.
  const forced = rows.filter((r) => r.forced !== undefined).length
  return [
    `last 24h: ${rows.length} admission${rows.length === 1 ? '' : 's'}, ${waited} of them waited`,
    `waited:   p50 ${pct(waits, 50)}s   p90 ${pct(waits, 90)}s   max ${Math.max(...waits)}s`,
    ...(kinds === '' ? [] : [`slots:    ${kinds}`]),
    ...(forced > 0 ? [`forced:   ${forced}  (waited past the bound and took the overflow slot: something held a slot too long)`] : []),
    ...(remoteLine === null ? [] : [remoteLine]),
    ...(watchLine === null ? [] : [watchLine]),
    ...(noFilesLine === null ? [] : [noFilesLine]),
    ...(inheritedLine === null ? [] : [inheritedLine]),
    ...(refusedLine === null ? [] : [refusedLine]),
    bypassLine,
  ].join('\n')
}
