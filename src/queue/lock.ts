// N slots, held by the KERNEL.
//
// A slot is an advisory lock on an open file DESCRIPTOR (kernel-lock.ts), on the file
// `<dir>/slots/slot-<i>`. This design follows two that failed, both measured:
//
//   - a hand-made staleness rule (a pid check, a start token, a maximum hold, a takeover): 4
//     processes at budget 1 against a crashed holder gave 2 or 3 winners at once in 16 of 20
//     rounds;
//   - a lockfile library with a timeout: its reclaim is stat, rmdir, mkdir, and 6 contenders
//     released together on a stale lock gave a double admission in 7 of 25 rounds. Without a
//     start barrier the same test was clean 20 of 20, which is how the race hid.
//
// This design cannot have that class of bug, for three reasons:
//
//   - THERE IS NO TIMEOUT, so no staleness, so no reclaim, so no reclaim race.
//   - THE KERNEL RELEASES THE LOCK WHEN THE HOLDER DIES, at once (SIGKILL included). Crash
//     recovery is not code this package owns.
//   - THE HOLDER IS WHOEVER HAS THE DESCRIPTOR OPEN, so "which process holds it" cannot be got
//     wrong.
//
// The cost: the holder must stay alive while it holds. And one thing the kernel does not do: a
// holder that is alive but WEDGED keeps its slot for ever. Death is handled; hanging is not. That
// bound is deliberate; admit.ts owns the waiter's side of it (the one overflow slot).
//
// The file the holder writes into its slot (the "stamp": one JSON line with its pid, the time and
// a label) only LABELS the slot. The lock decides whether a slot is busy, never the text.
//
// THE FAST LANE is its own file, `<dir>/slots/fast-0`, beside the normal slots. A small run may
// take it when every normal slot is busy; nothing else does. Another copy of this queue code that
// predates the fast lane never sees fast-0, so it cannot take it. A fast lane that cannot be made
// or opened for want of permission (a slots folder made in advance and not writable, a read-only
// file system) is ABSENT: the small run waits for a normal slot like a big run. It is never a
// bypass, which would run the small run unqueued and with no cap. A NORMAL slot that cannot be
// opened is still a bypass: the queue then has no slot at all, and a wait would never end.
import { fstatSync, ftruncateSync, mkdirSync, readSync, statSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { CEILING } from './budget.js'
import { isName, probeKernelLock, tryKernelLock, type LockAnswer } from './kernel-lock.js'

/** Which kind of slot a run holds: one of the budget, the one overflow, or the fast lane. */
export type SlotKind = 'normal' | 'fast' | 'overflow'

/** The file name of the fast-lane slot. */
export const FAST_SLOT = 'fast-0'

export interface LockOptions {
  budget: number
  /** What the slot is held FOR, written into the slot file so `dvitest status` can name it. */
  label?: string
  /**
   * The first index to try; default 0. It exists for one caller: the bounded wait in admit.ts,
   * which asks for `budget + 1` slots and must be able to take ONLY the overflow one. Without it,
   * a normal slot that frees between that call and the one before it is taken and reported as an
   * overflow admission.
   */
  from?: number
  /** Also try the fast-lane slot, after every normal slot (a small run). */
  fast?: boolean
}

/** A slot the kernel says is held, and what its holder wrote about itself. */
export interface Holder {
  /** The slot file name: `slot-<i>` or `fast-0`. */
  name: string
  kind: SlotKind
  /** The slot index, or -1 for the fast lane. */
  index: number
  /** The holder's pid, or 0 when the stamp is missing or unreadable: never a guess. */
  pid: number
  /** Epoch ms the stamp was written, or 0 when unknown. */
  since: number
  what: string
  /** Whether `pid` is a process that exists now. A stamp can outlive its writer. */
  alive: boolean
  /** Whether the KERNEL answered for this slot. False: it could not be looked at, so it is shown
   *  as busy, but it is no proof that anyone holds it. */
  measured: boolean
}

export interface Slot {
  /** The index of a normal or overflow slot; -1 for the fast lane or a bypass. */
  index: number
  /** The slot file name; '' on a bypass. */
  name: string
  /** True when the queue itself could not be used and the run goes on unqueued. Say so. */
  bypassed: boolean
  /** Why, when a slot FILE was the cause: a sentence and a remedy, printed on one line. */
  cause?: { reason: string; fix: string }
  /** The locked descriptor; -1 on a bypass. */
  fd: number
  release: () => void
}

/** 0600: the stamp carries the run's arguments, and an argument can carry a token. */
const SLOT_MODE = 0o600

export const slotsDir = (dir: string): string => join(dir, 'slots')
export const slotPath = (dir: string, i: number): string => join(slotsDir(dir), `slot-${i}`)
export const fastPath = (dir: string): string => join(slotsDir(dir), FAST_SLOT)

const BYPASS: Slot = { index: -1, name: '', bypassed: true, fd: -1, release: () => {} }

const slotFix = (slots: string): string =>
  `Fix the permissions on ${slots}, or remove that folder while no run holds a slot (it is made again on the next run). Leave the queue folder itself alone: it holds the journal.`

/** Why ONE SLOT FILE makes the queue bypass: the sentence and the remedy the run prints. A slot
 *  that is not a regular file is removed by a person, never by the queue. */
function slotRefusal(path: string, slots: string, a: Extract<LockAnswer, { kind: 'not-a-file' | 'damaged' }>): { reason: string; fix: string } {
  if (a.kind === 'not-a-file') {
    return {
      reason: a.is === 'other' ? `slot file ${path} is not a regular file` : `slot file ${path} is not a regular file (${isName(a.is)})`,
      fix: `Remove ${path}; the queue makes it again as a regular file.`,
    }
  }
  switch (a.at) {
    case 'mkdir':
      return { reason: `slot file ${path} cannot be created (${a.code})`, fix: slotFix(slots) }
    case 'open':
      return { reason: `slot file ${path} cannot be opened (${a.code})`, fix: slotFix(slots) }
    case 'stat':
      return { reason: `slot file ${path} cannot be examined (${a.code})`, fix: slotFix(slots) }
    case 'lock':
      return { reason: `slot file ${path} cannot be locked (${a.code})`, fix: slotFix(slots) }
  }
}

/** Write the holder's stamp into the slot it has just won. Best effort: the kernel has already
 *  granted the lock, and a label that cannot be written must never fail the admission. */
export function stampHolder(fd: number, label: string | undefined, pid: number = process.pid): void {
  try {
    ftruncateSync(fd, 0)
    writeSync(fd, `${JSON.stringify({ pid, since: Date.now(), what: label ?? '' })}\n`, 0)
  } catch {
    /* the slot is held either way; the status just cannot name the holder */
  }
}

/**
 * Wipe the stamp, on release, so a FREE slot carries no name. A status read takes each lock for
 * an instant to ask the kernel, so two readers can see each other's probe as "busy"; with the
 * stamp wiped, that shows as "holder unknown" and never names a run that ended long ago.
 *
 * It checks that the descriptor still points at this slot file before it truncates through it:
 * a stale descriptor number would otherwise zero whatever file the system has since given it.
 */
export function unstamp(fd: number, path: string): void {
  try {
    const mine = fstatSync(fd)
    const slot = statSync(path)
    if (mine.ino !== slot.ino || mine.dev !== slot.dev) return
    ftruncateSync(fd, 0)
  } catch {
    /* a stamp left behind is handled by the liveness check of the reader */
  }
}

/** The errnos that say "this process may not make or open the file": the fast lane is then absent. A full disk
 * (ENOSPC, EDQUOT) is not in the set on purpose: it is a real fault, so it stays a loud bypass. */
const NO_ACCESS = new Set(['EACCES', 'EPERM', 'EROFS'])

function take(path: string, name: string, index: number, label: string | undefined, slots: string, absentIfNoAccess = false): Slot | 'contended' | 'absent' {
  const a = tryKernelLock(path, { create: true, mode: SLOT_MODE })
  if (a.kind === 'contended') return 'contended'
  if (absentIfNoAccess && a.kind === 'damaged' && (a.at === 'mkdir' || a.at === 'open') && NO_ACCESS.has(a.code)) return 'absent'
  if (a.kind !== 'held') return { ...BYPASS, cause: slotRefusal(path, slots, a) }
  stampHolder(a.fd, label)
  let released = false
  return {
    index,
    name,
    bypassed: false,
    fd: a.fd,
    release: () => {
      if (released) return
      released = true
      unstamp(a.fd, path) // BEFORE the unlock: a free slot must never carry a name
      a.release()
    },
  }
}

/**
 * Take a free slot: a normal one from `from` to `budget - 1`, then (with `fast`) the fast lane.
 * `null` when all of them are held (a fast lane this process may not open counts as held), or a
 * BYPASS when the queue itself cannot be used.
 *
 * It FAILS OPEN, in one place: an error that is not "someone else holds this" gives a bypass,
 * never a refusal or a throw. A queue that answered "busy" for an unwritable folder would make
 * its caller wait for ever.
 */
export function acquireSlot(dir: string, o: LockOptions): Slot | null {
  const slots = slotsDir(dir)
  try {
    // a `slots` that cannot be a folder (a file in its place, no write permission) is a bypass
    mkdirSync(slots, { recursive: true })
  } catch {
    return BYPASS
  }
  // a non-finite `from` is 0: NaN would walk no index at all and read as "every slot is busy"
  const first = Number.isFinite(o.from) ? Math.max(0, Math.floor(o.from as number)) : 0
  for (let i = first; i < Math.floor(o.budget); i++) {
    const got = take(slotPath(dir, i), `slot-${i}`, i, o.label, slots)
    if (got !== 'contended' && got !== 'absent') return got
  }
  if (o.fast === true) {
    const got = take(fastPath(dir), FAST_SLOT, -1, o.label, slots, true)
    if (got !== 'contended' && got !== 'absent') return got
  }
  return null
}

/**
 * Who holds what, right now. Read-only. It looks at every slot file a queue on this machine can
 * use: slot-0 to slot-CEILING (the largest budget and its overflow) and fast-0. `budget` decides
 * only how each is named: below it, normal; at or above it, overflow.
 *
 * THE LOCK DECIDES BUSY; THE FILE ONLY LABELS IT. A reader that trusted the text would name a
 * holder that ended minutes ago.
 */
export function slotHolders(dir: string, o: { budget: number }): Holder[] {
  const held: Holder[] = []
  const names: { name: string; path: string; index: number; kind: SlotKind }[] = []
  for (let i = 0; i <= Math.max(CEILING, Math.floor(o.budget)); i++) {
    names.push({ name: `slot-${i}`, path: slotPath(dir, i), index: i, kind: i < o.budget ? 'normal' : 'overflow' })
  }
  names.push({ name: FAST_SLOT, path: fastPath(dir), index: -1, kind: 'fast' })
  for (const s of names) {
    let raw = ''
    // The stamp is read through the probe's own descriptor, with a POSITIONED read (which cannot
    // block, even on a FIFO). The stamp is under 1 KB: the label is cut to 120 characters.
    const a = probeKernelLock(s.path, (fd) => {
      try {
        const buf = Buffer.alloc(4096)
        raw = buf.toString('utf8', 0, readSync(fd, buf, 0, buf.length, 0))
      } catch {
        /* an unreadable stamp never turns a busy slot into a free one */
      }
    })
    if (a.kind === 'absent' || a.kind === 'free') continue
    if (a.kind === 'not-a-file') {
      held.push({ ...s, pid: 0, since: 0, what: `the slot file is ${isName(a.is)}, not a regular file`, alive: false, measured: false })
      continue
    }
    if (a.kind === 'damaged' && (a.at === 'open' || a.at === 'mkdir')) {
      held.push({ ...s, pid: 0, since: 0, what: 'unreadable: the queue folder is damaged', alive: false, measured: false })
      continue
    }
    let label: { pid?: unknown; since?: unknown; what?: unknown } = {}
    try {
      const parsed: unknown = JSON.parse(raw)
      if (parsed !== null && typeof parsed === 'object') label = parsed as typeof label
    } catch {
      /* an unparseable stamp never turns a busy slot into a free one */
    }
    const pid = typeof label.pid === 'number' ? label.pid : 0
    held.push({
      ...s,
      pid,
      since: typeof label.since === 'number' ? label.since : 0,
      what: typeof label.what === 'string' && label.what !== '' ? label.what : 'unknown',
      alive: pidAlive(pid),
      measured: a.kind === 'contended',
    })
  }
  return held
}

/** Does this pid exist? EPERM means it exists and belongs to another user. */
function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid < 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}
