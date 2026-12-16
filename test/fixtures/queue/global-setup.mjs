import { appendFileSync, closeSync, constants, openSync } from 'node:fs'
import { join } from 'node:path'
import fsx from 'fs-native-extensions'

// The user's own globalSetup. DVT_GS_TS gets the time it ran (epoch ms), so a cell can compare
// it with the time of the admission.
//
// DVT_TEARDOWN: it also returns a teardown that waits 300 ms and then looks at the queue's
// slot-0 from THIS process (the vitest main process, the slot's holder) on a descriptor of its
// own: the lock belongs to the open file description, so a second descriptor of the holder's own
// process sees it held. It appends "<held|free|absent> <epoch ms>" to DVT_TEARDOWN. Before that it
// checks that such a look can give both answers here: a file it locks on one descriptor reads
// "held" on a second one, and "free" once unlocked ("probe-ok" or "probe-broken").
//
// DVT_TEARDOWN_THROW=1: its teardown throws (vitest makes the exit code 1 after its onClose hooks).
export default function () {
  if (process.env.DVT_GS_TS) appendFileSync(process.env.DVT_GS_TS, `${Date.now()}\n`)
  if (process.env.DVT_TEARDOWN_THROW === '1') {
    return () => {
      throw new Error('the teardown failed')
    }
  }
  const out = process.env.DVT_TEARDOWN
  if (!out) return
  return async () => {
    await new Promise((r) => setTimeout(r, 300))
    const queue = process.env.DVITEST_QUEUE_DIR
    const ctl = join(queue, 'teardown-control')
    const fd = openSync(ctl, constants.O_RDWR | constants.O_CREAT, 0o600)
    const locked = fsx.tryLock(fd)
    const whileLocked = probe(ctl)
    fsx.unlock(fd)
    closeSync(fd)
    const afterUnlock = probe(ctl)
    const ok = locked && whileLocked === 'held' && afterUnlock === 'free'
    appendFileSync(out, `${ok ? 'probe-ok' : 'probe-broken'}\n${probe(join(queue, 'slots', 'slot-0'))} ${Date.now()}\n`)
  }
}

function probe(path) {
  let fd
  try {
    fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW)
  } catch {
    return 'absent'
  }
  try {
    if (!fsx.tryLock(fd)) return 'held'
    fsx.unlock(fd)
    return 'free'
  } finally {
    closeSync(fd)
  }
}
