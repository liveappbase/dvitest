// The remote runs of this machine IN FLIGHT now, made visible to a status reader. One route rule
// reads it too: a target's `preferFiles` takes a big run only when this machine has no run in
// flight on it (remote/start.ts; a list that cannot be read counts as one).
//
// Each remote ATTEMPT (one target, one run) holds a kernel lock on its own file,
// `<dir>/remote/<runId>.<target>.json`, for the whole transport run (send, install, run). The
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
import { lstatSync, mkdirSync, readSync, readdirSync, renameSync, unlinkSync, writeSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { probeKernelLock, tryKernelLock } from './kernel-lock.js'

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

/** Say "this attempt is in flight": a locked file for it. Null when it cannot. */
export function enterInFlight(dir: string, f: InFlight): InFlightTicket | null {
  if (!isAbsolute(dir)) return null
  const rd = remoteDir(dir)
  try {
    mkdirSync(rd, { recursive: true })
  } catch {
    return null
  }
  sweepInFlight(dir, Date.now())
  const temp = join(rd, `.tmp-${randomBytes(6).toString('hex')}`)
  const final = join(rd, `${part(f.runId)}.${part(f.target)}.json`)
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
