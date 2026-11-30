// The runs WAITING for a slot, made visible to `dvitest status`. Display only: nothing here
// decides who is admitted.
//
// THE KERNEL ANSWERS "IS THIS WAITER ALIVE?", NEVER THE FILE. Each waiter holds a kernel lock on
// its own file, `<dir>/waiting/w-*`, for as long as it waits, and the kernel drops that lock when
// the process dies. So a file whose lock is HELD is a live waiter, and a file whose lock is FREE
// is a dead waiter's leftover, never listed. (An earlier design judged a ticket's liveness from
// its contents, and a ticket that could not be parsed lived for ever.)
//
// THE NEXT WAITER SWEEPS LEFTOVERS: it removes a `w-*` file whose lock is free. That is safe
// because a live waiter's file always has its lock held: it is locked under a temporary name
// FIRST and only then renamed into place. A temporary file is removed only when its lock is free
// AND it is older than a minute.
//
// It NEVER FAILS A RUN: every failure here answers null or lists less.
import { lstatSync, mkdirSync, readSync, readdirSync, renameSync, unlinkSync, writeSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { probeKernelLock, tryKernelLock } from './kernel-lock.js'

export const WAITING_DIR = 'waiting'
const TEMP_MAX_AGE_MS = 60_000
const LABEL_MAX = 4096

export interface Waiter {
  pid: number
  /** Epoch ms the wait began. */
  since: number
  what: string
  kind: string
  tree: string
}

export interface WaiterTicket {
  /** Remove the file, then drop the lock. It may be called twice. */
  leave: () => void
}

const waitingDir = (dir: string): string => join(dir, WAITING_DIR)

/** Say "I am waiting": write a locked file for this process. Null when it cannot. */
export function enterWaiting(dir: string, w: Omit<Waiter, 'pid'>): WaiterTicket | null {
  if (!isAbsolute(dir)) return null
  const wd = waitingDir(dir)
  try {
    mkdirSync(wd, { recursive: true })
  } catch {
    return null
  }
  sweepWaiters(dir, Date.now())
  const tag = `${process.pid}-${Math.max(0, Math.floor(w.since))}-${randomBytes(4).toString('hex')}`
  const temp = join(wd, `.tmp-${tag}`)
  const final = join(wd, `w-${tag}`)
  // LOCKED BEFORE IT HAS ITS REAL NAME: the sweep's whole safety argument
  const a = tryKernelLock(temp, { create: true, mode: 0o600 })
  if (a.kind !== 'held') return null
  try {
    writeSync(a.fd, `${JSON.stringify({ pid: process.pid, since: w.since, what: w.what, kind: w.kind, tree: w.tree })}\n`, 0)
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

/** Remove dead waiters' files. A file whose lock is held is never touched. Never throws. */
export function sweepWaiters(dir: string, now: number): void {
  let names: string[]
  try {
    names = readdirSync(waitingDir(dir))
  } catch {
    return
  }
  for (const name of names) {
    const path = join(waitingDir(dir), name)
    try {
      if (name.startsWith('w-')) {
        if (probeKernelLock(path).kind === 'free') unlinkSync(path)
      } else if (name.startsWith('.tmp-')) {
        const st = lstatSync(path)
        if (st.isFile() && now - st.mtimeMs > TEMP_MAX_AGE_MS && probeKernelLock(path).kind === 'free') unlinkSync(path)
      }
      // anything else is not ours to remove
    } catch {
      /* the next sweep tries again */
    }
  }
}

/**
 * Who is waiting now, oldest first, and how many waiter files could not be read. Read-only. What
 * could not be measured is COUNTED, so damage never reads as "nobody waits".
 */
export function listWaiters(dir: string): { waiters: Waiter[]; unreadable: number } {
  let names: string[]
  try {
    names = readdirSync(waitingDir(dir))
  } catch (e) {
    return { waiters: [], unreadable: (e as NodeJS.ErrnoException).code === 'ENOENT' ? 0 : 1 }
  }
  const waiters: Waiter[] = []
  let unreadable = 0
  for (const name of names) {
    if (!name.startsWith('w-')) continue
    let raw = ''
    const a = probeKernelLock(join(waitingDir(dir), name), (fd) => {
      try {
        const buf = Buffer.alloc(LABEL_MAX)
        raw = buf.toString('utf8', 0, readSync(fd, buf, 0, buf.length, 0))
      } catch {
        /* counted below */
      }
    })
    if (a.kind === 'free' || a.kind === 'absent') continue // dead, or it left in between
    if (a.kind !== 'contended') {
      unreadable++
      continue
    }
    const w = parseLabel(raw)
    if (w === null) unreadable++
    else waiters.push(w)
  }
  return { waiters: waiters.toSorted((x, y) => x.since - y.since || x.pid - y.pid), unreadable }
}

function parseLabel(raw: string): Waiter | null {
  try {
    const v = JSON.parse(raw) as Partial<Waiter> | null
    if (v === null || typeof v !== 'object') return null
    if (typeof v.pid !== 'number' || typeof v.since !== 'number') return null
    return {
      pid: v.pid,
      since: v.since,
      what: typeof v.what === 'string' ? v.what : '',
      kind: typeof v.kind === 'string' ? v.kind : '',
      tree: typeof v.tree === 'string' ? v.tree : '',
    }
  } catch {
    return null
  }
}
