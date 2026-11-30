import { ForksPoolWorker, ThreadsPoolWorker } from 'vitest/node'
import type { PoolOptions, PoolRunnerInitializer, PoolWorker } from 'vitest/node'
import { fileURLToPath } from 'node:url'
import { queuePlugin, tracker, type QueuePluginOptions } from './plugin.js'
import { CHILD_ENV } from './queue/config.js'
export type { QueuePluginOptions, QueueSeam, Decision, SeamContext } from './plugin.js'
export type { QueueOptions } from './queue/config.js'

/** The built-in vitest worker a dvitest worker hands each test file to. */
export type DvitestWorker = 'forks' | 'threads'

export interface DvitestOptions extends QueuePluginOptions {
  /** The built-in worker to run test files in. Default: `forks`, vitest 5's default pool. */
  worker?: DvitestWorker
}

/** What `dvitest()` returns: a vitest pool, and also a vite plugin that adds the queue. */
export interface DvitestPlugin extends PoolRunnerInitializer {
  readonly name: string
  config: (config: { test?: Record<string, unknown> }) => void
  configureVitest: (ctx: { vitest: any }) => void
}

/** The pool name vitest reports for files run by dvitest. */
export const POOL_NAME = 'dvitest'

/**
 * The recursion marker. A vitest process started BY dvitest sets `DVITEST_CHILD=1`. In such a
 * process `dvitest()` returns a pool NAMED as the built-in worker (`forks` or `threads`): vitest
 * runs its own worker for a built-in name, so dvitest's pool never loads itself again. As a
 * plugin it changes no pool and adds the queue in its nested form: the run takes no slot of its
 * own and is journaled as inherited, and a policy still runs for it, so the marker set by hand
 * does not get a run past a refusal.
 */
export { CHILD_ENV }

const WORKERS: Record<DvitestWorker, new (options: PoolOptions) => PoolWorker> = {
  forks: ForksPoolWorker,
  threads: ThreadsPoolWorker,
}

/** dvitest's own globalSetup, put first by the plugin (global-setup.ts). */
const MARKER_SETUP = (): string => fileURLToPath(new URL('./global-setup.js', import.meta.url))

/**
 * Wrap a vitest worker: name it dvitest, and count its start and its stop for the queue (the
 * queue checks that no worker started before its admission, and in watch mode it waits for this
 * run's worker stops before it gives the slot back).
 */
function track(inner: PoolWorker): PoolWorker {
  // vitest reuses a worker (isolate: false) only when the worker's name equals the task's pool
  // name, and gives the worker's name to the tests as their pool.
  Object.defineProperty(inner, 'name', { value: POOL_NAME, enumerable: true })
  const workers = tracker()
  const start = inner.start.bind(inner)
  const stop = inner.stop.bind(inner)
  inner.start = () => {
    workers.started++
    return start()
  }
  inner.stop = () => {
    const p = stop()
    workers.stops.add(p)
    const done = (): void => {
      workers.stops.delete(p)
    }
    p.then(done, done)
    return p
  }
  return inner
}

const isWorker = (v: unknown): v is DvitestWorker => v === 'forks' || v === 'threads'

/**
 * dvitest. Use it as a PLUGIN, `plugins: [dvitest()]`: it sets the pool to dvitest and adds the
 * machine-wide queue. Or as a POOL, `test: { pool: dvitest() }`: the pass-through pool alone,
 * with no queue.
 *
 * As a plugin it takes the worker from the config's own `pool: 'forks' | 'threads'` when
 * `worker` is not given, and refuses any other pool. Every call to `createPoolWorker` makes a new
 * vitest worker of the chosen kind.
 */
export function dvitest(opts: DvitestOptions = {}): DvitestPlugin | DvitestWorker {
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
  // Under the marker: a pool named as the built-in worker (vitest runs its own worker for that
  // name, so the pool form is the plain pool), and, as a plugin, the queue alone (nested: it
  // takes no slot, and the policy runs).
  if (process.env[CHILD_ENV] === '1') {
    const kind = worker as DvitestWorker
    return {
      name: kind,
      config() {},
      configureVitest: queuePlugin(opts).configureVitest,
      createPoolWorker: (options: PoolOptions): PoolWorker => new WORKERS[kind](options),
    }
  }

  /** The worker of each project, by project name, as the plugin's config hook found it. */
  const byProject = new Map<string, DvitestWorker>()
  const queue = queuePlugin(opts)
  const self: DvitestPlugin = {
    name: POOL_NAME,
    config(config) {
      const test = (config.test ??= {})
      const prior = test.pool
      let chosen: DvitestWorker = worker
      if (prior !== undefined && prior !== self) {
        if (isWorker(prior)) chosen = opts.worker ?? prior
        else if (!(typeof prior === 'object' && prior !== null && (prior as { name?: unknown }).name === POOL_NAME)) {
          const name = typeof prior === 'string' ? prior : String((prior as { name?: unknown } | null)?.name)
          throw new Error(
            `dvitest: the config sets pool "${name}". The dvitest plugin runs vitest's forks or threads worker: ` +
              `remove the pool option, or set it to 'forks' or 'threads'.`,
          )
        }
      }
      byProject.set(typeof test.name === 'string' ? test.name : '', chosen)
      test.pool = self
      const setup = MARKER_SETUP()
      const gs = test.globalSetup
      const list = gs === undefined ? [] : Array.isArray(gs) ? (gs as unknown[]) : [gs]
      if (!list.includes(setup)) test.globalSetup = [setup, ...list]
    },
    configureVitest: queue.configureVitest,
    createPoolWorker(options: PoolOptions): PoolWorker {
      const kind = byProject.get(options.project.name) ?? byProject.get('') ?? (worker as DvitestWorker)
      return track(new WORKERS[kind](options))
    },
  }
  return self
}

export default dvitest
