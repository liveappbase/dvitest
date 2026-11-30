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
// zero. A bypass and an inherited run held no slot and write no hold row either.
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { SlotKind } from './lock.js'

/** Extra journal fields a caller adds (dvitest's `annotate`): plain values only. */
export type Fields = Record<string, string | number | boolean | null>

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
  [extra: string]: unknown
}

const admitsFile = (dir: string): string => join(dir, 'admits.jsonl')
const holdsFile = (dir: string): string => join(dir, 'holds.jsonl')

/** The one construction every journal write goes through. */
function append(file: string, dir: string, r: AdmitRecord | HoldRecord): void {
  // NEVER A RELATIVE PATH: a relative queue folder would give every working directory its own
  // private journal, mistaken for the machine-wide one.
  if (!isAbsolute(dir)) return
  try {
    mkdirSync(dir, { recursive: true })
    appendFileSync(file, `${JSON.stringify(r)}\n`)
  } catch {
    /* never fails the admission, or the release, it describes */
  }
}

export function recordAdmit(dir: string, r: AdmitRecord): void {
  append(admitsFile(dir), dir, r)
}

/** Called by a release, AFTER the slot is given back. Never throws. */
export function recordHold(dir: string, r: HoldRecord): void {
  append(holdsFile(dir), dir, r)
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
 * A BYPASS and an INHERITED run are not admissions: each has `waitedS: 0` by construction, and
 * counting them would show healthy zero waits for runs that never entered the queue. They are
 * counted on lines of their own, because a queue quietly decaying to nothing is the failure this
 * journal exists to show.
 */
export function statsReport(dir: string, nowMs: number = Date.now()): string {
  const all = readAdmits(dir, nowMs - 24 * 3600_000)
  const bypassed = all.filter((r) => r.bypassed)
  const inherited = all.filter((r) => !r.bypassed && String(r.kind).includes('inherited'))
  const rows = all.filter((r) => !r.bypassed && !String(r.kind).includes('inherited'))
  const bypassLine = `bypassed: ${bypassed.length}${bypassed.length > 0 ? '  (the queue could not be used; these took no slot)' : ''}`
  const inheritedLine = inherited.length > 0 ? `inherited: ${inherited.length}  (an ancestor held the slot; these took none of their own)` : null
  if (rows.length === 0) {
    const unreadable = admitsUnreadable(dir)
    if (unreadable !== null) return `last 24h: the admission journal cannot be read (${unreadable}); this is NOT "no admissions"`
    if (all.length === 0) return 'last 24h: no admissions recorded yet'
    return ['last 24h: no run took a slot of its own', ...(inheritedLine === null ? [] : [inheritedLine]), bypassLine].join('\n')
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
    ...(inheritedLine === null ? [] : [inheritedLine]),
    bypassLine,
  ].join('\n')
}
