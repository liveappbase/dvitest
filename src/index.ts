import { ForksPoolWorker, ThreadsPoolWorker } from 'vitest/node'
import type { PoolOptions, PoolRunnerInitializer, PoolWorker } from 'vitest/node'
import { fileURLToPath } from 'node:url'
import { queuePlugin, rootTargetsUnread, tracker, type QueuePluginOptions } from './plugin.js'
import { CHILD_ENV } from './queue/config.js'
import { checkRemoteOptions } from './remote/config.js'
import { mergeMachineTargets } from './remote/machine.js'
export type { QueuePluginOptions, QueueSeam, Decision, SeamContext } from './plugin.js'
export type { QueueOptions } from './queue/config.js'
export type { HealthOptions, RemoteOptions, Requires, Route, Target, Transport, TransportResult, TransportRun } from './remote/types.js'
import type { Route } from './remote/types.js'
export { secretMatchHashes } from './remote/sendcheck.js'

/** The remote options this dvitest has, by name: a config uses one only when its installed dvitest
 *  names it here. `maxInFlight` is not one a config sets: it is the machine-file key this dvitest
 *  reads (a machine file holds it only when every dvitest that reads the file names it). */
export const REMOTE_FEATURES: readonly string[] = Object.freeze(['machineTargets', 'maxFiles', 'traitsFor', 'localOnly', 'pathPrepend', 'targetEnv', 'preferFiles', 'neverLocal', 'slot', 'wrap', 'leaseMaxMin', 'neverLocalMaxMin', 'maxInFlight'])

/** What a dvitest() resolved: its route, its targets (after the machine file), and which of the
 *  project's run options are set. */
export interface DvitestResolved {
  route: Route
  /** The machine file read for this project, or null when it did not opt in. */
  machineFile: string | null
  targets: { name: string; maxFiles: number | null; paused: boolean; from: 'project' | 'machine' }[]
  install: boolean
  traitsFor: boolean
  localOnly: boolean
}

/** Where a dvitest() object keeps what it resolved (a global symbol: another copy of dvitest reads it). */
const RESOLVED = Symbol.for('dvitest.resolved')

/** THE SUPPORTED READ of what a dvitest() resolved, or null for an object dvitest() did not make. */
export function readResolved(plugin: unknown): DvitestResolved | null {
  if (plugin === null || typeof plugin !== 'object') return null
  const r = (plugin as Record<symbol, unknown>)[RESOLVED]
  return r === undefined ? null : (structuredClone(r) as DvitestResolved)
}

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
  configureServer?: (server: any) => void
}

/** The targets of a dvitest() object, for the plugin form to find on a pool it replaces. */
const TARGETS = Symbol.for('dvitest.targets')
/** The reporter that a plugin with targets adds to the root config (one per start). */
const ROOT_WATCH = Symbol.for('dvitest.rootWatch')

/** THE POOL FORM WITH TARGETS: vitest calls no plugin hook of a pool, so its targets cannot be read. */
const POOL_TARGETS =
  'dvitest: targets are set on dvitest() used as a pool (test.pool), and vitest calls no plugin hook of a pool, so the run cannot go to a target. Use the plugin form: plugins: [dvitest({ targets })]'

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
 * Wrap a vitest worker: name it dvitest, and count its start for the queue (the queue checks that
 * no worker started before its admission).
 */
function track(inner: PoolWorker): PoolWorker {
  // vitest reuses a worker (isolate: false) only when the worker's name equals the task's pool
  // name, and gives the worker's name to the tests as their pool.
  Object.defineProperty(inner, 'name', { value: POOL_NAME, enumerable: true })
  const workers = tracker()
  const start = inner.start.bind(inner)
  inner.start = () => {
    workers.started++
    return start()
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
export function dvitest(given: DvitestOptions = {}): DvitestPlugin | DvitestWorker {
  // A CONFIG ERROR is said by the config check, as in 0.2.1, before the merge or anything else reads
  // the project's targets
  checkRemoteOptions(given)
  // THE ONE MERGE POINT (remote/machine.ts): a project that says `machineTargets: true` gets this
  // computer's machine targets here, before the merged list's config check (queuePlugin), the target
  // count, the pool-form check, the root reporter and the route; every later step sees one list
  const { opts, machineFile, fromMachine } = mergeMachineTargets(given)
  const resolved: DvitestResolved = {
    route: opts.route ?? 'manual',
    machineFile,
    targets: (opts.targets ?? []).map((t) => ({ name: t.name, maxFiles: t.maxFiles ?? null, paused: t.paused === true, from: fromMachine.has(t.name) ? 'machine' : 'project' })),
    install: typeof opts.install === 'string' && opts.install.trim() !== '',
    traitsFor: typeof opts.traitsFor === 'function',
    localOnly: typeof opts.localOnly === 'function',
  }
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
    const child: DvitestPlugin = {
      name: kind,
      config() {},
      configureVitest: queuePlugin(opts).configureVitest,
      createPoolWorker: (options: PoolOptions): PoolWorker => new WORKERS[kind](options),
    }
    Object.defineProperty(child, RESOLVED, { value: resolved })
    return child
  }

  /** The worker of each project, by project name, as the plugin's config hook found it. */
  const byProject = new Map<string, DvitestWorker>()
  const queue = queuePlugin(opts)
  const targets = opts.targets?.length ?? 0
  /** Did vite call this object's config hook (the plugin form)? A pool is called by vitest only. */
  let asPlugin = false
  const self: DvitestPlugin = {
    name: POOL_NAME,
    config(config) {
      asPlugin = true
      const test = (config.test ??= {})
      const prior = test.pool
      let chosen: DvitestWorker = worker
      if (prior !== undefined && prior !== self) {
        if (isWorker(prior)) chosen = opts.worker ?? prior
        else if (typeof prior === 'object' && prior !== null && ((prior as Record<symbol, unknown>)[TARGETS] ?? 0) !== 0) throw new Error(POOL_TARGETS)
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
    // A ROOT CONFIG'S TARGETS (plugin.ts, rootTargetsUnread): vite calls this for the root's server
    // too, which configureVitest never sees in a project-based run; the root's reporters are the run's
    configureServer(server: any) {
      // (neverLocal too: a project that does not extend the root config never asks it)
      if (targets === 0 && opts.neverLocal === undefined) return
      const reporters: unknown = server?.config?.test?.reporters
      if (!Array.isArray(reporters) || reporters.some((r) => (r as Record<symbol, unknown> | null)?.[ROOT_WATCH] === true)) return
      reporters.push({ [ROOT_WATCH]: true, onInit: (vitest: any) => rootTargetsUnread(vitest, opts) })
    },
    createPoolWorker(options: PoolOptions): PoolWorker {
      if (!asPlugin && targets > 0) throw new Error(POOL_TARGETS)
      const kind = byProject.get(options.project.name) ?? byProject.get('') ?? (worker as DvitestWorker)
      return track(new WORKERS[kind](options))
    },
  }
  Object.defineProperty(self, TARGETS, { value: targets })
  Object.defineProperty(self, RESOLVED, { value: resolved })
  return self
}

export default dvitest
