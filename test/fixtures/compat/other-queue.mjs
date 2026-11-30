// A COPY of another project's queue lock code, kept as that project ships it: the slot paths,
// the open flags, the lock call and the holder stamp. It is a test FIXTURE, not dvitest code.
// Cell 5 runs it beside dvitest's own queue on the same directory, to prove the two queues
// exclude each other: if they did not, a machine running both would admit twice the budget.
//
// It must never import dvitest code, and it must not be changed to make a cell pass. A change
// here is a change to what "compatible" means.
//
// WHAT IT PROVES, AND WHAT IT DOES NOT. This file is a rewrite of that code's lock path, not its
// source file, and it imports the fs-native-extensions that dvitest itself installs. So cell 5
// proves that the two lock PROTOCOLS (the slot paths, the open flags, the lock call, the stamp)
// exclude each other when both use one copy of the lock library. It cannot catch the other
// project moving to another lock library, or to a version of this one that locks differently:
// that split needs a cell run against the other project's own install.
import { closeSync, constants, fstatSync, ftruncateSync, mkdirSync, openSync, statSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import fsx from 'fs-native-extensions'

const OPEN = constants.O_RDWR | constants.O_NOFOLLOW
const CREATE = OPEN | constants.O_CREAT

const slotsDir = (dir) => join(dir, 'slots')
const slotPath = (dir, i) => join(slotsDir(dir), `slot-${i}`)

function tryKernelLock(path) {
  let fd
  try {
    fd = openSync(path, CREATE, 0o600)
  } catch {
    return { kind: 'damaged' }
  }
  const st = fstatSync(fd)
  if (!st.isFile()) {
    closeSync(fd)
    return { kind: 'not-a-file' }
  }
  if (!fsx.tryLock(fd)) {
    closeSync(fd)
    return { kind: 'contended' }
  }
  let released = false
  return {
    kind: 'held',
    fd,
    release: () => {
      if (released) return
      released = true
      try { fsx.unlock(fd) } catch {}
      try { closeSync(fd) } catch {}
    },
  }
}

export function stampHolder(fd, label, pid = process.pid) {
  try {
    ftruncateSync(fd, 0)
    writeSync(fd, `${JSON.stringify({ pid, since: Date.now(), what: label ?? '' })}\n`, 0)
  } catch {}
}

function unstamp(fd, path) {
  try {
    const mine = fstatSync(fd)
    const slot = statSync(path)
    if (mine.ino !== slot.ino || mine.dev !== slot.dev) return
    ftruncateSync(fd, 0)
  } catch {}
}

/** Take any free slot from `from` to budget-1; null when all are held. */
export function acquireSlot(dir, o) {
  try {
    mkdirSync(slotsDir(dir), { recursive: true })
  } catch {
    return { index: -1, bypassed: true, fd: -1, release: () => {} }
  }
  const first = Number.isFinite(o.from) ? Math.max(0, Math.floor(o.from)) : 0
  for (let i = first; i < Math.floor(o.budget); i++) {
    const path = slotPath(dir, i)
    const a = tryKernelLock(path)
    if (a.kind === 'contended') continue
    if (a.kind !== 'held') return { index: -1, bypassed: true, fd: -1, release: () => {} }
    stampHolder(a.fd, o.label)
    return {
      index: i,
      bypassed: false,
      fd: a.fd,
      release: () => {
        unstamp(a.fd, path)
        a.release()
      },
    }
  }
  return null
}
