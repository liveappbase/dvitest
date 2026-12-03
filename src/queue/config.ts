// Every queue setting, resolved once: an option given to dvitest() > an environment variable >
// derived > default.
//
//   DVITEST_QUEUE_DIR    the queue folder (default: ~/.dvitest/queue). Every run on the machine
//                        that should share one budget must use the same folder.
//   DVITEST_QUEUE_SLOTS  the budget: how many runs may hold a normal slot at once (1 to 4).
//                        Default: one per 8 effective cpus.
//   DVITEST_QUEUE_HELD   set by an admitted run for its children: an ancestor already holds a
//                        slot, so a nested run takes none of its own (it would otherwise queue
//                        behind its own parent). Its value names the kind of slot: `normal`, or
//                        `fast` (the fast lane). A nested run under `fast`, or under a value it
//                        does not know (`1`, from an earlier build, too), gets the fast lane's
//                        worker cap: a cap too many is safe, an uncapped run on the fast lane is
//                        not.
//   DVITEST_CHILD        set to 1 for a vitest process that dvitest starts: it is nested, so it
//                        takes no slot of its own either (as with DVITEST_QUEUE_HELD). Its run is
//                        still journaled, and a policy still runs for it.
//
// THERE IS NO SWITCH TO TURN THE QUEUE OFF. A queue with an off switch that waiters learn about
// decays into a queue nobody is in. What replaces it is the BOUNDED WAIT (admit.ts): past
// `maxWaitMs` a waiter takes the ONE overflow slot, so the machine stays bounded at budget + 1.
// The one way the queue is off is a queue with no absolute folder to live in, and that says so.
//
// The bound is on how long a WAITER waits, never on how long a HOLDER holds: nothing here can
// take a slot from a live process. A wedged holder is found with `dvitest status` and ended by a
// person.
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { CEILING, effectiveCpus, slotBudget } from './budget.js'

export interface QueueOptions {
  /** The queue folder. Default: DVITEST_QUEUE_DIR, else ~/.dvitest/queue. */
  dir?: string
  /** How many runs may hold a normal slot at once, 1 to 4. Default: DVITEST_QUEUE_SLOTS, else derived. */
  budget?: number
  /**
   * How long a run waits before it takes the overflow slot anyway. It must be longer than a
   * healthy run holds a slot, or the overflow slot is taken during healthy work and the machine
   * runs one more run than its budget. Default: 2 hours.
   */
  maxWaitMs?: number
  /** How often a waiting run prints a line. Default: 30 s. */
  heartbeatMs?: number
  /** How often a waiting run tries again. Default: 1 s. */
  pollMs?: number
  /**
   * The command a waiting run's lines name to show the queue. Default: `dvitest status` for the
   * default folder; for any other folder, the same command with DVITEST_QUEUE_DIR set to it.
   */
  statusCommand?: string
}

export interface QueueConfig extends HeldState {
  enabled: boolean
  /** Why the queue is off; null when it is on. */
  offReason: string | null
  dir: string
  budget: number
  budgetSource: 'option' | 'env' | 'derived'
  /** The effective cpus the budget derives from. */
  cpus: number
  heartbeatMs: number
  maxWaitMs: number
  pollMs: number
  /** The caller's status command; undefined when none was given (admit.ts then names its own). */
  statusCommand?: string
}

export const DIR_ENV = 'DVITEST_QUEUE_DIR'
export const SLOTS_ENV = 'DVITEST_QUEUE_SLOTS'
export const HELD_ENV = 'DVITEST_QUEUE_HELD'
/** The marker's values: the kind of slot an ancestor holds. */
export const HELD_NORMAL = 'normal'
export const HELD_FAST = 'fast'
/** The recursion marker: a vitest process started BY dvitest. */
export const CHILD_ENV = 'DVITEST_CHILD'
export const DEFAULT_MAX_WAIT_MS = 2 * 3600_000
const DEFAULT_HEARTBEAT_MS = 30_000
const DEFAULT_POLL_MS = 1000

/** A strictly positive finite number, else null. Never 0 (a 0 heartbeat is a tight loop) and
 *  never NaN (NaN compares false against every bound). */
function pos(v: unknown): number | null {
  if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) return null
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : null
}

/** What the nested-run markers say. It reads the environment only and never throws, so a run can
 *  know it is nested before the queue's settings are read. */
export interface HeldState {
  /** An ancestor holds a slot for this run (DVITEST_QUEUE_HELD set), or the run is nested
   *  (DVITEST_CHILD=1). */
  inherited: boolean
  /** A nested run gets the fast lane's worker cap: an ancestor holds the fast lane, or a slot
   *  the marker does not name as `normal`. */
  nestedCap: boolean
}

export function heldState(env: Record<string, string | undefined> = process.env): HeldState {
  const held = env[HELD_ENV]
  return {
    // an EMPTY value is not a held slot: `export VAR=` sets the empty string
    inherited: (held !== undefined && held !== '') || env[CHILD_ENV] === '1',
    nestedCap: held !== undefined && held !== '' && held !== HELD_NORMAL,
  }
}

/** ~/.dvitest/queue, or '' when there is no home to put it in: no HOME, and os.homedir() throws
 *  (a uid with no passwd entry) or names none. The folder a plain `dvitest status` reads when
 *  DVITEST_QUEUE_DIR is not set. */
export function defaultQueueDir(env: Record<string, string | undefined>): string {
  let home = env.HOME
  if (home === undefined) {
    try {
      home = homedir()
    } catch {
      home = ''
    }
  }
  return home === '' ? '' : join(home, '.dvitest', 'queue')
}

export function queueConfig(o: QueueOptions = {}, env: Record<string, string | undefined> = process.env, cpus: number = effectiveCpus()): QueueConfig {
  const dirGiven = o.dir ?? (env[DIR_ENV] !== undefined && env[DIR_ENV] !== '' ? env[DIR_ENV] : undefined)
  // HOME is read only when no folder is given: a given folder must work with no HOME too
  const dir = dirGiven ?? defaultQueueDir(env)
  // A RELATIVE folder would give every working directory its own private queue while all of
  // them believe they share one. Off, and said.
  const placeless = !isAbsolute(dir)
  const offReason = placeless
    ? dir === ''
      ? `no HOME and no ${DIR_ENV}: nowhere machine-wide to put the queue`
      : `the queue folder ${dir} is not an absolute path, so every folder would get its own private queue`
    : null

  const fromOption = pos(o.budget)
  const fromEnv = pos(env[SLOTS_ENV])
  const set = fromOption ?? fromEnv
  // FLOORED and clamped to the same ceiling as the derived budget: a budget of 1.5 would make a
  // `for (i < budget)` loop walk two slots.
  const budget = Math.floor(Math.min(CEILING, Math.max(1, set ?? slotBudget(cpus))))
  return {
    enabled: !placeless,
    offReason,
    ...heldState(env),
    dir,
    budget,
    budgetSource: fromOption !== null ? 'option' : fromEnv !== null ? 'env' : 'derived',
    cpus,
    heartbeatMs: pos(o.heartbeatMs) ?? DEFAULT_HEARTBEAT_MS,
    maxWaitMs: pos(o.maxWaitMs) ?? DEFAULT_MAX_WAIT_MS,
    pollMs: pos(o.pollMs) ?? DEFAULT_POLL_MS,
    ...(typeof o.statusCommand === 'string' && o.statusCommand.trim() !== '' ? { statusCommand: o.statusCommand } : {}),
  }
}
