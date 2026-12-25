// The kernel advisory lock: a lock the kernel drops when its holder dies.
//
// macOS takes it with flock(2), Linux with an open-file-description lock (fcntl F_OFD_SETLK),
// both through fs-native-extensions (prebuilt; no compiler). Both belong to the open file
// DESCRIPTION, so a second open in the same process conflicts exactly as another process does,
// and a probe that opens, tries and closes a second descriptor never drops a lock its own process
// holds (a POSIX fcntl lock belongs to the process and would be dropped).
//
// Where the two kernels differ, the answer is typed. On a FIFO the raw lock throws ENOTSUP on
// macOS and is GRANTED on Linux; on a read-only descriptor it is granted on macOS and refused
// (EBADF) on Linux. So this file opens the descriptor itself (O_RDWR, never a caller's) and
// `fstat`s it BEFORE any lock is asked: a lock path that is not a regular file is `not-a-file`
// on both systems, never a lock. A symlink AT the lock path is refused (O_NOFOLLOW; it binds the
// last component only, so a symlinked parent folder still resolves): following one with O_CREAT
// makes the link's target appear. Contention (the kernel says someone holds it) is never the
// same answer as damage (a step failed, with its errno), so each caller maps each answer itself.
//
// Node opens with O_CLOEXEC, so a lock reaches a child process only when the descriptor is
// passed in its `stdio`. The kernel frees it when the last descriptor on the description closes
// (a holder's death included), or on LOCK_UN from any of them.
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, type Stats } from 'node:fs'
import { dirname } from 'node:path'
import fsx from 'fs-native-extensions'

/** What is at a lock path that is not a regular file. */
export type NotAFile = 'fifo' | 'directory' | 'socket' | 'device' | 'symlink' | 'other'

export type LockAnswer =
  /** The caller owns `fd`. `release()` is LOCK_UN, then close; it may be called twice. */
  | { kind: 'held'; fd: number; release: () => void }
  /** Another description holds it. */
  | { kind: 'contended' }
  /** The path names something that is not a regular file; nothing was locked. */
  | { kind: 'not-a-file'; is: NotAFile }
  /** A step failed: making the folder, opening, `fstat`, or the lock call; `code` is the errno. */
  | { kind: 'damaged'; at: 'mkdir' | 'open' | 'stat' | 'lock'; code: string }

/** A reader's answer: `free` a moment ago, `absent` (a probe never creates the file), or why not. */
export type ProbeAnswer = { kind: 'free' } | { kind: 'absent' } | Exclude<LockAnswer, { kind: 'held' }>

const OPEN = constants.O_RDWR | constants.O_NOFOLLOW
const CREATE = OPEN | constants.O_CREAT

const errno = (e: unknown): string => (e as NodeJS.ErrnoException | null)?.code ?? 'UNKNOWN'

function notAFile(st: Stats): NotAFile {
  if (st.isFIFO()) return 'fifo'
  if (st.isDirectory()) return 'directory'
  if (st.isSocket()) return 'socket'
  if (st.isCharacterDevice() || st.isBlockDevice()) return 'device'
  if (st.isSymbolicLink()) return 'symlink'
  return 'other'
}

/** Why an open failed: what is at the path when it is not a regular file (asked of `lstat`,
 *  never read from the errno), else the open's own errno. */
function openRefusal(path: string, e: unknown): Extract<LockAnswer, { kind: 'not-a-file' | 'damaged' }> {
  try {
    const st = lstatSync(path)
    if (!st.isFile()) return { kind: 'not-a-file', is: notAFile(st) }
  } catch {
    /* the open's errno is the answer */
  }
  return { kind: 'damaged', at: 'open', code: errno(e) }
}

/** `fstat` first, then the lock call. The descriptor is still open on return. */
function judge(fd: number): { kind: 'held' } | Exclude<LockAnswer, { kind: 'held' }> {
  let st: Stats
  try {
    st = fstatSync(fd)
  } catch (e) {
    return { kind: 'damaged', at: 'stat', code: errno(e) }
  }
  if (!st.isFile()) return { kind: 'not-a-file', is: notAFile(st) }
  try {
    return fsx.tryLock(fd) ? { kind: 'held' } : { kind: 'contended' }
  } catch (e) {
    return { kind: 'damaged', at: 'lock', code: errno(e) }
  }
}

function closeQuietly(fd: number): void {
  try {
    closeSync(fd)
  } catch {
    /* already gone */
  }
}

/**
 * Take the lock on `path` without waiting. With `create`, a missing file is made (mode `mode`,
 * default 0600) and so is its folder; without it, a missing file is `damaged` at `open`. On every
 * answer but `held` the descriptor is closed.
 */
export function tryKernelLock(path: string, o: { create: boolean; mode?: number }): LockAnswer {
  if (o.create) {
    try {
      mkdirSync(dirname(path), { recursive: true })
    } catch (e) {
      return { kind: 'damaged', at: 'mkdir', code: errno(e) }
    }
  }
  let fd: number
  try {
    fd = o.create ? openSync(path, CREATE, o.mode ?? 0o600) : openSync(path, OPEN)
  } catch (e) {
    return openRefusal(path, e)
  }
  const a = judge(fd)
  if (a.kind !== 'held') {
    closeQuietly(fd)
    return a
  }
  let released = false
  return {
    kind: 'held',
    fd,
    release: () => {
      // Once only: a second close would close whatever file the system has since given this number.
      if (released) return
      released = true
      // LOCK_UN is needed as well as the close: a child that was handed the descriptor shares the
      // description, and closing our copy alone would leave the lock held for the child's life.
      try {
        fsx.unlock(fd)
      } catch {
        /* the close below drops this process's hold regardless */
      }
      closeQuietly(fd)
    },
  }
}

/**
 * Is the lock on `path` free right now? It takes the lock and lets go at once (there is no "is it
 * locked" that does not take it), and it NEVER creates the file. A status read, and ONE admission
 * reads it: a limit's count (inflight.ts countInFlight, under the target's short lock in
 * takePlace). That use is sound AMONG THE AUTO RUNS of this dvitest: a ticket is locked before it
 * gets its real name and an auto run writes a ticket of that target only under the same short lock,
 * so during the count no other auto run adds one; a ticket that ends mid-count is counted as live
 * (one too many, never one too few), and a probe's brief take of a dead ticket's free lock takes
 * nothing from a live run. A manual run, a run on the target before it had a limit and an older
 * dvitest write tickets without the short lock: a ticket of theirs already there is counted, and
 * one that appears during the count may not be.
 *
 * `peek`, when given, runs on the probe's OWN descriptor for a regular file whose lock was not
 * free, before the close. A caller that labels its lock file reads the label through the object
 * the kernel answered for, never by a second lookup by name: the file could be swapped for a
 * FIFO in between, and a read of a FIFO with no writer blocks for ever.
 */
export function probeKernelLock(path: string, peek?: (fd: number) => void): ProbeAnswer {
  let fd: number
  try {
    fd = openSync(path, OPEN)
  } catch (e) {
    return errno(e) === 'ENOENT' ? { kind: 'absent' } : openRefusal(path, e)
  }
  try {
    const a = judge(fd)
    if (a.kind === 'held') {
      try {
        fsx.unlock(fd)
      } catch {
        /* the close below drops it */
      }
      return { kind: 'free' }
    }
    if (peek !== undefined && (a.kind === 'contended' || (a.kind === 'damaged' && a.at === 'lock'))) peek(fd)
    return a
  } finally {
    closeQuietly(fd)
  }
}

/** "a FIFO", "a directory", ... for a sentence. */
export function isName(is: NotAFile): string {
  switch (is) {
    case 'fifo':
      return 'a FIFO'
    case 'directory':
      return 'a directory'
    case 'socket':
      return 'a socket'
    case 'device':
      return 'a device'
    case 'symlink':
      return 'a symlink'
    case 'other':
      return 'not a regular file'
  }
}
