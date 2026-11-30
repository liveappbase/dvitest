// What `dvitest status` prints: the held slots (with their kind), the runs waiting, and the last
// 24 hours of waits. Read-only: it creates no file and takes no slot for longer than an instant.
import { slotHolders } from './lock.js'
import { statsReport } from './record.js'
import { listWaiters } from './waiters.js'

const ago = (nowMs: number, sinceMs: number): string => {
  if (sinceMs <= 0) return 'since an unknown time'
  const s = Math.max(0, Math.round((nowMs - sinceMs) / 1000))
  return s < 120 ? `for ${s}s` : s < 7200 ? `for ${Math.round(s / 60)}m` : `for ${Math.round(s / 3600)}h`
}

export function statusReport(dir: string, budget: number, nowMs: number = Date.now()): string {
  const out: string[] = [`queue: ${dir}`, `budget: ${budget} normal slot${budget === 1 ? '' : 's'}, 1 overflow slot, 1 fast lane`]

  const held = slotHolders(dir, { budget })
  if (held.length === 0) out.push('held: no slot is held')
  else {
    out.push(`held: ${held.length}`)
    for (const h of held) {
      const who = !h.measured
        ? `could not be looked at: ${h.what}`
        : h.pid === 0
          ? `holder unknown: ${h.what}`
          : // a live pid may have been reused by another process: status does not tell them apart
            `pid ${h.pid}${h.alive ? ' alive (not checked for reuse)' : ' (gone; a child it started may hold it)'} ${ago(nowMs, h.since)}: ${h.what}`
      out.push(`  ${h.name}  ${h.kind}  ${who}`)
    }
  }

  const { waiters, unreadable } = listWaiters(dir)
  if (waiters.length === 0 && unreadable === 0) out.push('waiting: nobody is waiting')
  else {
    out.push(`waiting: ${waiters.length}${unreadable > 0 ? ` (and ${unreadable} waiter file${unreadable === 1 ? '' : 's'} that could not be read)` : ''}`)
    for (const w of waiters) out.push(`  pid ${w.pid} ${ago(nowMs, w.since)}: ${w.what}`)
  }

  out.push(statsReport(dir, nowMs))
  return out.join('\n')
}
