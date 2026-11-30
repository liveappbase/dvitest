// How many runs may hold a normal slot at once.
//
// The goal is that ONE run finishes quickly, not that many runs finish slowly. So this is not
// "how many test runs fit on the machine": it is "how many run at FULL SPEED without slowing each
// other", a smaller number. An admitted run keeps every worker its config gives it; the queue
// makes the NEXT run wait instead of making both slower.
//
// The budget is a pure function of the machine's EFFECTIVE cpus and nothing else. An earlier
// design sized it from the live load average, and that measures its own output: the load already
// includes the runs the queue admitted, so two admitted runs looked like room for two more. The
// load average also lags by a minute, so as a controller it admits a burst and then holds back
// after the burst has gone.
//
// A known bound: the effective cpus belong to a PROCESS (its affinity mask and its cgroup). Two
// processes on one queue dir with different masks or cgroups derive different budgets, and the
// one with the smaller budget never looks at the higher slots. Give such processes their own
// queue dir, or set the budget.
import { readFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { join } from 'node:path'

/**
 * Cores per admitted run. What is known only bounds it: 16 cores must give 2 runs and 8 cores 1,
 * so any value from 6 to 8 fits, and they disagree on 12 to 15 cores. 8 is the cautious end of
 * that band: it admits the fewest runs. It is a stated guess, not a measured knee.
 */
export const CORES_PER_RUN = 8
/** Never 0: a queue that admits nobody is worse than the contention it prevents. */
const FLOOR = 1
/** An unmeasured safety stop; it first changes the answer at 40 effective cores. */
export const CEILING = 4

export interface CapacityInputs {
  /** `availableParallelism()` by default; injected so a test can drive a machine it is not on. */
  parallelism?: number
  /** The cgroup mount point (default /sys/fs/cgroup); injected for the same reason. */
  cgroupRoot?: string
}

const CGROUP_MOUNT = '/sys/fs/cgroup'

function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

/** A strictly positive finite number from a kernel file's field, else null. */
function posNum(raw: string | undefined | null): number | null {
  if (raw === undefined || raw === null) return null
  const n = Number(raw.trim())
  return Number.isFinite(n) && n > 0 ? n : null
}

/**
 * The CPU quota in whole CPUs, or null when there is none. Rounded DOWN, then at least 1: a
 * quota of 1.5 CPUs licenses one and a half, and granting two whole ones is how a container ends
 * up thrashing; 0.5 is still a machine that can run one run, slowly.
 *
 * An unreadable or garbled limit is an ABSENT limit, never a zero: a zero would serialise every
 * machine that has a stray byte in a file most of them do not even have.
 */
export function cgroupQuota(root: string = CGROUP_MOUNT): number | null {
  // cgroup v2: one file, "<quota|max> <period>".
  const v2 = readOrNull(join(root, 'cpu.max'))
  if (v2 !== null) {
    const [quota, period] = v2.trim().split(/\s+/)
    if (quota !== 'max') {
      const q = posNum(quota)
      const p = posNum(period)
      if (q !== null && p !== null) return Math.max(1, Math.floor(q / p))
    }
    // A malformed v2 file does not mean "look at v1": this IS a v2 host.
    return null
  }
  // cgroup v1: two files. A quota of -1 is the kernel's "unlimited", which posNum rejects.
  const q = posNum(readOrNull(join(root, 'cpu', 'cpu.cfs_quota_us')))
  const p = posNum(readOrNull(join(root, 'cpu', 'cpu.cfs_period_us')))
  if (q !== null && p !== null) return Math.max(1, Math.floor(q / p))
  return null
}

/**
 * How many CPUs this process may actually use, as a whole number >= 1: the smaller of the
 * affinity count (which cpus) and the cgroup quota (how much of them). `availableParallelism()`
 * alone honours an affinity mask but not a CPU quota, so a container limited to 2 CPUs would
 * report the host's cores and be sized wrongly in the dangerous direction.
 */
export function effectiveCpus({ parallelism, cgroupRoot }: CapacityInputs = {}): number {
  const raw = parallelism ?? availableParallelism()
  const affinity = Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 1
  const quota = cgroupQuota(cgroupRoot)
  return quota === null ? affinity : Math.max(1, Math.min(affinity, quota))
}

/**
 * How many runs may hold a normal slot at once: one per CORES_PER_RUN effective cpus, from 1 to
 * CEILING. Unusable input gives 1, never NaN: NaN slots compare false against every bound and
 * would admit for ever. Serial is the safe answer.
 */
export function slotBudget(cpus: number = effectiveCpus()): number {
  if (!Number.isFinite(cpus) || cpus < 1) return FLOOR
  return Math.min(CEILING, Math.max(FLOOR, Math.floor(cpus / CORES_PER_RUN)))
}
