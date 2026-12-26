// What `dvitest status` prints: the held slots (with their kind), the runs waiting, and the last
// 24 hours of waits; and with `--json`, the slots and the waiting runs as data. Read-only: it
// creates no file and takes no slot for longer than an instant.
import type { QueueConfig } from './config.js'
import { FAST_SLOT, slotHolders, type SlotKind } from './lock.js'
import { statsReport } from './record.js'
import { limitState } from './inflight.js'
import { listWaiters, type Waiter } from './waiters.js'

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

  // THE LIMITS of targets (remote/run.ts): a short lock that is held or cannot be used, and each ticket that cannot be read
  const lim = limitState(dir)
  // (an unreadable ticket is under its own heading: a user with no limits sees no `limits:`)
  if (lim.locks.length > 0) {
    out.push('limits:')
    for (const l of lim.locks) out.push(`  ${l.target}: its lock ${l.state === 'held' ? 'is held' : l.state}`)
  }
  if (lim.unreadable.length > 0) {
    out.push('in-flight files:')
    for (const u of lim.unreadable) out.push(`  ${u.target}: a ticket cannot be read: ${u.name} (${u.why})`)
  }

  out.push(statsReport(dir, nowMs))
  return out.join('\n')
}

/** The version of the `--json` shapes. A breaking change raises it; a reader refuses one it does not know. */
export const STATE_SCHEMA = 1

export interface SlotView {
  name: string
  kind: SlotKind
  /** `not-measured`: the kernel could not be asked (a FIFO at the path, a damaged folder). Never free. */
  state: 'free' | 'held' | 'not-measured'
  what: string
  /** Only on a held slot; pid 0 when its stamp is missing or unreadable. */
  holder?: { pid: number; alive: boolean; since: number; label: string }
}

export interface QueueState {
  schema: typeof STATE_SCHEMA
  enabled: boolean
  offReason?: string
  dir: string
  /** Null when the queue is off: nothing was measured. */
  slots: SlotView[] | null
  waiting: { runs: Waiter[]; unreadable: number } | null
}

/** What `dvitest status --json` prints. Read-only, as statusReport. */
export function queueState(cfg: Pick<QueueConfig, 'enabled' | 'offReason' | 'dir' | 'budget'>): QueueState {
  if (!cfg.enabled) return { schema: STATE_SCHEMA, enabled: false, offReason: cfg.offReason ?? 'the queue is off', dir: cfg.dir, slots: null, waiting: null }
  const held = slotHolders(cfg.dir, { budget: cfg.budget })
  const byName = new Map(held.map((h) => [h.name, h]))
  const names: { name: string; kind: SlotKind }[] = []
  for (let i = 0; i <= cfg.budget; i++) names.push({ name: `slot-${i}`, kind: i < cfg.budget ? 'normal' : 'overflow' })
  for (const h of held) if (h.kind !== 'fast' && h.index > cfg.budget) names.push({ name: h.name, kind: h.kind })
  names.push({ name: FAST_SLOT, kind: 'fast' })
  const slots = names.map(({ name, kind }): SlotView => {
    const h = byName.get(name)
    if (h === undefined) return { name, kind, state: 'free', what: 'free' }
    if (!h.measured) return { name, kind, state: 'not-measured', what: h.what }
    return { name, kind, state: 'held', what: h.what, holder: { pid: h.pid, alive: h.alive, since: h.since, label: h.what } }
  })
  const { waiters, unreadable } = listWaiters(cfg.dir)
  return { schema: STATE_SCHEMA, enabled: true, dir: cfg.dir, slots, waiting: { runs: waiters, unreadable } }
}
