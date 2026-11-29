import { ForksPoolWorker, ThreadsPoolWorker } from 'vitest/node'
import type { PoolOptions, PoolRunnerInitializer, PoolWorker } from 'vitest/node'

/** The built-in vitest worker a dvitest worker hands each test file to. */
export type DvitestWorker = 'forks' | 'threads'

export interface DvitestOptions {
  /** The built-in worker to run test files in. Default: `forks`, vitest 5's default pool. */
  worker?: DvitestWorker
}

/** The pool name vitest reports for files run by dvitest. */
export const POOL_NAME = 'dvitest'

/**
 * The recursion marker. A vitest process started BY dvitest sets `DVITEST_CHILD=1`, and in
 * such a process `dvitest()` returns the plain built-in pool name, so dvitest never loads
 * itself again.
 */
export const CHILD_ENV = 'DVITEST_CHILD'

const WORKERS: Record<DvitestWorker, new (options: PoolOptions) => PoolWorker> = {
  forks: ForksPoolWorker,
  threads: ThreadsPoolWorker,
}

/**
 * A vitest pool. Use it as `test: { pool: dvitest() }` in a vitest config.
 *
 * It has no side effects and keeps no state: every call to `createPoolWorker` makes a new
 * vitest worker of the chosen kind.
 */
export function dvitest(opts: DvitestOptions = {}): PoolRunnerInitializer | DvitestWorker {
  const worker: string = opts.worker ?? 'forks'
  if (worker === 'vmForks' || worker === 'vmThreads') {
    throw new Error(
      `dvitest: worker "${worker}" is not supported. vitest's runtime changes its behaviour for vmForks and ` +
        `vmThreads by the pool name, and a dvitest pool is named "${POOL_NAME}". ` +
        `Use pool: "${worker}" without dvitest.`,
    )
  }
  if (worker !== 'forks' && worker !== 'threads') {
    throw new Error(`dvitest: unknown worker "${worker}". Use "forks" or "threads".`)
  }
  if (process.env[CHILD_ENV] === '1') return worker

  const Worker = WORKERS[worker]
  return {
    name: POOL_NAME,
    createPoolWorker(options: PoolOptions): PoolWorker {
      const inner = new Worker(options)
      // vitest reuses a worker (isolate: false) only when the worker's name equals the
      // task's pool name, and gives the worker's name to the tests as their pool.
      Object.defineProperty(inner, 'name', { value: POOL_NAME, enumerable: true })
      return inner
    },
  }
}

export default dvitest
