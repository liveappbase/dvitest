// The remote runs of this machine IN FLIGHT now, made visible to a status reader. One route rule
// reads it too: a target's `preferFiles` takes a big run only when this machine has no run in
// flight on it (remote/start.ts; a list that cannot be read counts as one).
//
// Each remote ATTEMPT (one target, one run) holds a kernel lock on its own file,
// `<dir>/remote/<runId>.<target>.json`, for the whole transport run (send, install, run). An attempt
// on a LIMITED target (takePlace below) writes `<runId>.<target>+<12 hex>.json` instead, a new name
// per attempt, so a late sweep of an older attempt's path never removes a newer ticket the count
// needs; both shapes count, and only their canonical spelling (an escaped alias is no ticket). The
// kernel drops the lock when the process dies, so a file whose lock is held is a live attempt and
// a file whose lock is free is a dead one's leftover, never listed. As with the waiter files
// (waiters.ts), the file is locked under a temporary name FIRST and only then renamed into place,
// so the next attempt may sweep every file whose lock is free. The reader never writes.
//
// THE TREE: the run's folder NAME (never a path), as the remote row names it. A reader keeps a tree
// only as a string of at most 255 characters with no `/`; a missing tree is unknown (an older dvitest
// writes none). The file is written once: a start mark that comes later is not in it.
//
// IT NEVER CHANGES A RUN: every failure here answers null or lists less, and is never thrown.
//
// THE LIMIT OF A TARGET (`maxInFlight`, remote/machine.ts): `takePlace` is the one decision. Under a
// short lock per target, `<dir>/remote/max.<target>.lock` (a stable file, never removed), it counts
// the live tickets named for the target and, under the limit, writes this attempt's ticket before the
// lock goes back, so two runs can never both take the last place. Only our own ticket names count; a
// ticket that cannot be probed, or whose label cannot be read or names another target, counts for the
// target its NAME names (`unreadable`): what cannot be measured is never a free place.
import { lstatSync, mkdirSync, readSync, readdirSync, renameSync, unlinkSync, writeSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { isName, probeKernelLock, tryKernelLock, type ProbeAnswer } from './kernel-lock.js'

export const REMOTE_DIR = 'remote'
const TEMP_MAX_AGE_MS = 60_000
const LABEL_MAX = 4096

export interface InFlight {
  runId: string
  target: string
  /** Epoch ms the attempt began. */
  since: number
  /** How many test files the run sends. */
  files: number
  /** The tree the run came from: a folder NAME, never a path. */
  tree?: string
}

/** A tree name a reader keeps: a string of at most 255 characters with no `/`. */
const treeOk = (v: unknown): v is string => typeof v === 'string' && v.length <= 255 && !v.includes('/')

export interface InFlightTicket {
  /** Remove the file, then drop the lock. It may be called twice. */
  leave: () => void
}

const remoteDir = (dir: string): string => join(dir, REMOTE_DIR)
const part = (s: string): string => encodeURIComponent(s)

/** A target's name (remote/config.ts): it never holds a `+`, so `+` ends it in a ticket's name. */
const TARGET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const RUN_ID = /^[A-Za-z0-9-]+$/
const TOKEN = /^[0-9a-f]{12}$/

/** The name of a new ticket: `<runId>.<target>+<12 hex>.json`. */
export const ticketName = (runId: string, target: string): string => `${part(runId)}.${part(target)}+${randomBytes(6).toString('hex')}.json`

/** The target a ticket's NAME names, or null for a name that is no ticket of ours. The new shape
 *  `<runId>.<target>+<12 hex>.json`, and the old one `<runId>.<target>.json` (an older dvitest). */
export function ticketTarget(name: string): string | null {
  if (name.startsWith('.') || !name.endsWith('.json')) return null
  const body = name.slice(0, -'.json'.length)
  const dot = body.indexOf('.')
  if (dot <= 0 || !RUN_ID.test(body.slice(0, dot))) return null
  let rest = body.slice(dot + 1)
  const plus = rest.indexOf('+')
  if (plus >= 0) {
    if (!TOKEN.test(rest.slice(plus + 1))) return null
    rest = rest.slice(0, plus)
  }
  let target: string
  try {
    target = decodeURIComponent(rest)
  } catch {
    return null
  }
  // THE CANONICAL SPELLING ONLY: `%61` is not a ticket of `a`
  return TARGET_NAME.test(target) && part(target) === rest ? target : null
}

/** Say "this attempt is in flight": a locked file for it. Null when it cannot. */
export function enterInFlight(dir: string, f: InFlight, o: { unique?: boolean } = {}): InFlightTicket | null {
  if (!isAbsolute(dir)) return null
  const rd = remoteDir(dir)
  try {
    mkdirSync(rd, { recursive: true })
  } catch {
    return null
  }
  sweepInFlight(dir, Date.now())
  const temp = join(rd, `.tmp-${randomBytes(6).toString('hex')}`)
  const final = join(rd, o.unique === true ? ticketName(f.runId, f.target) : `${part(f.runId)}.${part(f.target)}.json`)
  // LOCKED BEFORE IT HAS ITS REAL NAME: the sweep's whole safety argument
  const a = tryKernelLock(temp, { create: true, mode: 0o600 })
  if (a.kind !== 'held') return null
  try {
    writeSync(a.fd, `${JSON.stringify({ runId: f.runId, target: f.target, since: f.since, files: f.files, ...(f.tree === undefined ? {} : { tree: f.tree }) })}\n`, 0)
    renameSync(temp, final)
  } catch {
    try {
      unlinkSync(temp)
    } catch {
      /* the sweep removes it once it is old */
    }
    a.release()
    return null
  }
  let left = false
  return {
    leave: () => {
      if (left) return
      left = true
      // the file first, the lock after: while the lock is held no sweep removes it
      try {
        unlinkSync(final)
      } catch {
        /* already gone */
      }
      a.release()
    },
  }
}

/** Remove dead attempts' files. A file whose lock is held is never touched. Never throws. */
export function sweepInFlight(dir: string, now: number): void {
  let names: string[]
  try {
    names = readdirSync(remoteDir(dir))
  } catch {
    return
  }
  for (const name of names) {
    const path = join(remoteDir(dir), name)
    try {
      if (name.startsWith('.tmp-')) {
        const st = lstatSync(path)
        if (st.isFile() && now - st.mtimeMs > TEMP_MAX_AGE_MS && probeKernelLock(path).kind === 'free') unlinkSync(path)
      } else if (name.endsWith('.json')) {
        if (probeKernelLock(path).kind === 'free') unlinkSync(path)
      }
      // anything else is not ours to remove
    } catch {
      /* the next sweep tries again */
    }
  }
}

/**
 * The remote attempts in flight now, oldest first, and how many files could not be read.
 * Read-only. What could not be measured is COUNTED, so damage never reads as "nothing in flight".
 */
export function listInFlight(dir: string): { runs: InFlight[]; unreadable: number } {
  let names: string[]
  try {
    names = readdirSync(remoteDir(dir))
  } catch (e) {
    return { runs: [], unreadable: (e as NodeJS.ErrnoException).code === 'ENOENT' ? 0 : 1 }
  }
  const runs: InFlight[] = []
  let unreadable = 0
  for (const name of names) {
    if (name.startsWith('.') || !name.endsWith('.json')) continue
    let raw = ''
    const a = probeKernelLock(join(remoteDir(dir), name), (fd) => {
      try {
        const buf = Buffer.alloc(LABEL_MAX)
        raw = buf.toString('utf8', 0, readSync(fd, buf, 0, buf.length, 0))
      } catch {
        /* counted below */
      }
    })
    if (a.kind === 'free' || a.kind === 'absent') continue // dead, or it ended in between
    if (a.kind !== 'contended') {
      unreadable++
      continue
    }
    const f = parseLabel(raw)
    if (f === null) unreadable++
    else runs.push(f)
  }
  return { runs: runs.toSorted((x, y) => x.since - y.since || x.runId.localeCompare(y.runId) || x.target.localeCompare(y.target)), unreadable }
}

function parseLabel(raw: string): InFlight | null {
  try {
    const v = JSON.parse(raw) as Partial<InFlight> | null
    if (v === null || typeof v !== 'object') return null
    if (typeof v.runId !== 'string' || typeof v.target !== 'string' || typeof v.since !== 'number' || typeof v.files !== 'number') return null
    return { runId: v.runId, target: v.target, since: v.since, files: v.files, ...(treeOk(v.tree) ? { tree: v.tree } : {}) }
  } catch {
    return null
  }
}

/** The live tickets named for `target`, with how many of them could not be read (counted as live). */
export interface TargetCount {
  live: number
  unreadable: number
}

/** The live tickets of `target` in the queue folder, read fresh. Null when the folder cannot be
 *  read (no folder is none in flight). */
export function countInFlight(dir: string, target: string): TargetCount | null {
  let names: string[]
  try {
    names = readdirSync(remoteDir(dir))
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { live: 0, unreadable: 0 } : null
  }
  const c: TargetCount = { live: 0, unreadable: 0 }
  for (const name of names) {
    if (ticketTarget(name) !== target) continue
    let raw = ''
    const a = probeKernelLock(join(remoteDir(dir), name), (fd) => {
      try {
        const buf = Buffer.alloc(LABEL_MAX)
        raw = buf.toString('utf8', 0, readSync(fd, buf, 0, buf.length, 0))
      } catch {
        /* unreadable below */
      }
    })
    // dead, or it ended in between
    if (a.kind === 'free' || a.kind === 'absent') continue
    c.live++
    // A LABEL THAT NAMES ANOTHER TARGET, or none: the place is the name's, and it is not measured
    if (a.kind !== 'contended' || parseLabel(raw)?.target !== target) c.unreadable++
  }
  return c
}

/** Why a limited target takes no run now: `full` (the count is at the limit), `unreadable` (it is,
 *  counting what could not be read), `lock` (the short lock could not be taken), `no-ticket` (no
 *  ticket could be written, so the send could not be counted). */
export type PlaceWhy = 'full' | 'unreadable' | 'lock' | 'no-ticket'

export type Place =
  /** The ticket is written: `count` live tickets were there before it (`unreadable` of them could
   *  not be read), and `sentAt` was stamped after the count, before the ticket took its name. */
  | { kind: 'taken'; ticket: InFlightTicket; count: number; unreadable: number; sentAt: number }
  | { kind: PlaceWhy; count?: number; unreadable?: number; detail?: string; folder?: true }

/** The short lock's retry bound, and its interval. */
export const PLACE_LOCK_MS = 2000
const PLACE_RETRY_MS = 20

/** Test seams (global symbols, read at the point of use): a pause after the count, before the ticket
 *  (the short lock held), and a word when the short lock is held by another. */
const COUNTED = Symbol.for('dvitest.test.limitCounted')
const LOCK_BUSY = Symbol.for('dvitest.test.limitLockBusy')
const seam = <T>(k: symbol): T | undefined => (globalThis as Record<symbol, T | undefined>)[k]

/** The short lock of a target's limit. */
export const placeLock = (dir: string, target: string): string => join(remoteDir(dir), `max.${part(target)}.lock`)

const lockWhy = (a: Exclude<ProbeAnswer, { kind: 'free' | 'absent' | 'contended' }>): string => (a.kind === 'not-a-file' ? isName(a.is) : `${a.at} failed: ${a.code}`)

/**
 * TAKE A PLACE on a limited target: the short lock, the count, and under `max` this attempt's ticket,
 * written before the lock goes back. `write` makes the ticket (default: enterInFlight). Never throws.
 */
export async function takePlace(
  dir: string,
  f: InFlight,
  max: number,
  o: { now: () => number; write?: (dir: string, f: InFlight) => Promise<InFlightTicket | null>; lockMs?: number; signal?: AbortSignal; elapsed?: () => number },
): Promise<Place> {
  if (!isAbsolute(dir)) return { kind: 'no-ticket', detail: 'the queue folder is not absolute' }
  try {
    mkdirSync(remoteDir(dir), { recursive: true })
  } catch (e) {
    return { kind: 'no-ticket', detail: `the folder cannot be made: ${(e as NodeJS.ErrnoException).code ?? 'unknown'}` }
  }
  const path = placeLock(dir, f.target)
  // THE BOUND ON AN ELAPSED CLOCK (a wall clock stepped back must not stretch it); the stamps of the
  // ticket stay on the wall clock (`now`)
  const elapsed = o.elapsed ?? (() => performance.now())
  const until = elapsed() + (o.lockMs ?? PLACE_LOCK_MS)
  let lock
  let polls = 0
  for (;;) {
    lock = tryKernelLock(path, { create: true, mode: 0o600 })
    if (lock.kind === 'held') {
      // A LOCK TAKEN AFTER A CTRL-C, or on a poll past the bound, is let go at once: no count, no ticket
      if (o.signal?.aborted === true) {
        lock.release()
        return { kind: 'lock', detail: 'stopped' }
      }
      if (polls > 0 && elapsed() >= until) {
        lock.release()
        return { kind: 'lock', detail: `held by another run for ${Math.round((o.lockMs ?? PLACE_LOCK_MS) / 1000)} s` }
      }
      break
    }
    if (lock.kind !== 'contended') return { kind: 'lock', detail: lockWhy(lock) }
    // Ctrl-C ends the wait on the lock at once (the caller sees the abort)
    if (o.signal?.aborted === true) return { kind: 'lock', detail: 'stopped' }
    if (elapsed() >= until) return { kind: 'lock', detail: `held by another run for ${Math.round((o.lockMs ?? PLACE_LOCK_MS) / 1000)} s` }
    seam<(t: string) => void>(LOCK_BUSY)?.(f.target)
    polls++
    await new Promise<void>((r) => {
      const t = setTimeout(done, PLACE_RETRY_MS)
      function done() {
        clearTimeout(t)
        o.signal?.removeEventListener('abort', done)
        r()
      }
      o.signal?.addEventListener('abort', done, { once: true })
    })
  }
  try {
    const c = countInFlight(dir, f.target)
    await seam<(t: string) => Promise<void>>(COUNTED)?.(f.target)
    if (c === null) return { kind: 'unreadable', detail: 'the folder of the tickets cannot be read', folder: true }
    if (c.live >= max) return { kind: c.live - c.unreadable >= max ? 'full' : 'unreadable', count: c.live, unreadable: c.unreadable }
    // STAMPED AFTER THE COUNT that admitted it, before the ticket takes its name
    const sentAt = o.now()
    let ticket: InFlightTicket | null
    try {
      ticket = await (o.write ?? (async (d, x) => enterInFlight(d, x, { unique: true })))(dir, f)
    } catch {
      ticket = null
    }
    if (ticket === null) return { kind: 'no-ticket', count: c.live, unreadable: c.unreadable, detail: 'the ticket could not be written' }
    return { kind: 'taken', ticket, count: c.live, unreadable: c.unreadable, sentAt }
  } finally {
    lock.release()
  }
}

/** What `dvitest status` shows of the limits: each short lock that is held or cannot be used, and each ticket of ours that
 *  is held or cannot be probed and cannot be read, with no live run too. Read-only. */
export function limitState(dir: string): { locks: { target: string; state: string }[]; unreadable: { target: string; name: string; why: string }[] } {
  const out = { locks: [] as { target: string; state: string }[], unreadable: [] as { target: string; name: string; why: string }[] }
  let names: string[]
  try {
    names = readdirSync(remoteDir(dir))
  } catch {
    return out
  }
  for (const name of names.toSorted()) {
    const path = join(remoteDir(dir), name)
    const lock = /^max\.(.+)\.lock$/.exec(name)
    if (lock !== null) {
      let target: string
      try {
        target = decodeURIComponent(lock[1]!)
      } catch {
        continue
      }
      const a = probeKernelLock(path)
      // a free one is no state: the file stays after every run
      if (a.kind !== 'free' && a.kind !== 'absent') out.locks.push({ target, state: a.kind === 'contended' ? 'held' : `cannot be used (${lockWhy(a)})` })
      continue
    }
    const target = ticketTarget(name)
    if (target === null) continue
    let raw = ''
    const a = probeKernelLock(path, (fd) => {
      try {
        const buf = Buffer.alloc(LABEL_MAX)
        raw = buf.toString('utf8', 0, readSync(fd, buf, 0, buf.length, 0))
      } catch {
        /* unreadable */
      }
    })
    if (a.kind === 'free' || a.kind === 'absent') continue
    if (a.kind === 'contended') {
      const l = parseLabel(raw)
      if (l === null) out.unreadable.push({ target, name, why: 'its label cannot be read' })
      else if (l.target !== target) out.unreadable.push({ target, name, why: `its label names "${l.target}"` })
      continue
    }
    out.unreadable.push({ target, name, why: lockWhy(a) })
  }
  return out
}
