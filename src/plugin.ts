// The machine-wide queue, inside a vitest run.
//
// WHERE IT ADMITS. A vitest pool has no hook before a run, so the queue is a PLUGIN: its
// `configureVitest` hook adds a reporter, and the reporter admits in `onTestRunStart(specs)`.
// Measured on vitest 5.1, that hook is awaited before the user's globalSetup and before any
// worker starts, and it gets the RESOLVED list of test files for every run and every watch
// rerun. So a SMALL run is decided from the real file count, not from the command line.
// Admitting on the first worker start ran after the user's globalSetup; a globalSetup that
// admits released before the last worker exited; admitting at config load held a slot while a
// watcher sat idle.
//
// THE ORDER IS CHECKED WHEN IT RUNS. That onTestRunStart comes before globalSetup and the pool is
// what vitest does, not what it documents. So at admission the queue looks: has a globalSetup
// already run (dvitest adds a first globalSetup that marks it), or has a dvitest worker already
// started? If so it still admits (it fails open), journals `late: true` and prints one line.
//
// WHEN IT RELEASES. In run mode, at `vitest.onClose` (or at process exit): onTestRunEnd comes
// before the global teardown and before the workers have exited, so a release there lets the
// next run in while this one still uses the machine. In watch mode, at onTestRunEnd, after the
// stops of the workers this run's pool started: an idle watcher holds no slot, and a rerun
// admits again like any run.
//
// THE HOLDER is the vitest main process: the lock lives as long as it does, and its death (a
// Ctrl-C, a SIGKILL) frees the slot at once.
import type { TestSpecification } from 'vitest/node'
import type { Admission } from './queue/admit.js'
// config.ts loads no native module, so it is safe to import before the queue is loaded
import { HELD_ENV, type QueueOptions } from './queue/config.js'
import type { Fields } from './queue/record.js'

/** A run of at most this many test files is SMALL: it may take the fast lane. */
export const SMALL_MAX = 10
/**
 * A run on the fast lane gets at most this many workers. The budget assumes each admitted run
 * uses its share of the cpus; a fast-lane run is one more on top of the budget, so it must stay
 * small in workers as well as in files.
 */
export const FAST_WORKERS = 2

/** What a policy decides about a run: admit it, or refuse it with a message. */
export type Decision = 'admit' | { refuse: string }

export interface SeamContext {
  /** How many test files the run has. */
  files: number
  /** Whether the run is small (1 to SMALL_MAX files). */
  small: boolean
  watch: boolean
}

/**
 * The public seam for a project's own rules. Both are optional. A seam that throws never fails
 * the run: the run is admitted, and the journal row names the kind of error.
 */
export interface QueueSeam {
  /** Extra fields for both journal rows of this run. A field of the queue's own is never replaced. */
  annotate?: (specs: readonly TestSpecification[], ctx: SeamContext) => Fields | undefined
  /** Admit the run, or refuse it: a refused run does not run, and prints the message. */
  policy?: (specs: readonly TestSpecification[], ctx: SeamContext) => Decision | Promise<Decision>
}

export interface QueuePluginOptions extends QueueSeam {
  queue?: QueueOptions
}

/** The workers dvitest pools started, and the stops in flight. One per process. */
export interface WorkerTracker {
  started: number
  stops: Set<Promise<unknown>>
}

export interface RunHost {
  config: { watch: boolean }
}

export type QueueModule = typeof import('./queue/index.js')

export interface RunDeps {
  tracker: WorkerTracker
  globalSetupRan: () => boolean
  out: (line: string) => void
  /** The queue code. Loaded on demand: it carries a native module, and a queue that cannot load
   *  must give a run with no queue, never no run. */
  loadQueue: () => Promise<QueueModule>
}

const TRACKER = Symbol.for('dvitest.workers')
/** Set by dvitest's first globalSetup (global-setup.ts). */
export const GLOBAL_SETUP_MARK = Symbol.for('dvitest.globalSetupRan')
const HOOKED = Symbol.for('dvitest.hooked')

type Globals = Record<symbol, unknown>

/** The process's worker tracker (on globalThis, so every copy of this module shares it). */
export function tracker(): WorkerTracker {
  const g = globalThis as unknown as Globals
  g[TRACKER] ??= { started: 0, stops: new Set() } satisfies WorkerTracker
  return g[TRACKER] as WorkerTracker
}

function globalSetupRan(): boolean {
  return (globalThis as unknown as Globals)[GLOBAL_SETUP_MARK] === true
}

/** A policy's refusal: vitest prints the message, and the run does not run. */
class Refusal extends Error {
  constructor(message: string) {
    super(`dvitest: this run is refused — ${message}`)
    this.name = 'Refusal'
    this.stack = this.message
  }
}

const errorKind = (e: unknown): string => (e instanceof Error ? e.name : typeof e)

/** Only plain values from annotate: the journal is JSON lines. */
function plainFields(v: unknown): Fields {
  if (v === null || typeof v !== 'object') return {}
  const out: Fields = {}
  for (const [k, x] of Object.entries(v)) {
    if (x === null || typeof x === 'string' || typeof x === 'boolean' || (typeof x === 'number' && Number.isFinite(x))) out[k] = x
  }
  return out
}

/** The admission of one vitest instance: one per run, and one per watch rerun. */
export class QueueRun {
  private readonly deps: RunDeps
  private held: Admission | null = null
  private said = new Set<string>()
  private firstRun = true
  /** The tracker's count at the last release: a worker started since is a worker of this run. */
  private startedBase = 0
  private capped: { config: { maxWorkers: number }; was: number }[] = []
  private markerSet = false

  constructor(
    private readonly host: RunHost,
    private readonly opts: QueuePluginOptions,
    deps: Partial<RunDeps> = {},
  ) {
    this.deps = {
      tracker: deps.tracker ?? tracker(),
      globalSetupRan: deps.globalSetupRan ?? globalSetupRan,
      out: deps.out ?? ((line) => process.stderr.write(`${line}\n`)),
      loadQueue: deps.loadQueue ?? (() => import('./queue/index.js')),
    }
  }

  private sayOnce(line: string): void {
    if (this.said.has(line)) return
    this.said.add(line)
    this.deps.out(line)
  }

  async onTestRunStart(specs: readonly TestSpecification[]): Promise<void> {
    const first = this.firstRun
    this.firstRun = false
    if (this.held !== null) return
    let q: QueueModule
    try {
      q = await this.deps.loadQueue()
    } catch (e) {
      this.sayOnce(`dvitest: queue unavailable (${e instanceof Error ? e.message : String(e)}) — running unqueued`)
      return
    }
    try {
      const cfg = q.queueConfig(this.opts.queue ?? {}, process.env)
      if (!cfg.enabled) {
        this.sayOnce(`dvitest: admission bypassed (${cfg.offReason}) — running unqueued`)
        return
      }
      const files = specs.length
      const ctx: SeamContext = { files, small: files >= 1 && files <= SMALL_MAX, watch: this.host.config.watch === true }
      const fields: Fields = {}
      if (this.opts.annotate !== undefined) {
        try {
          Object.assign(fields, plainFields(this.opts.annotate(specs, ctx)))
        } catch (e) {
          fields.annotateError = errorKind(e)
        }
      }
      fields.specs = files
      if (cfg.inherited) {
        // an ancestor holds a slot for this run: take none, but be counted
        q.recordInherited(cfg.dir, cfg.budget, 'vitest', fields)
        return
      }
      if (this.opts.policy !== undefined) {
        let d: Decision | undefined
        try {
          d = await this.opts.policy(specs, ctx)
        } catch (e) {
          fields.policyError = errorKind(e)
        }
        if (d !== undefined && d !== null && typeof d === 'object' && typeof d.refuse === 'string') throw new Refusal(d.refuse)
      }
      const late = (first && this.deps.globalSetupRan()) || this.deps.tracker.started > this.startedBase
      if (late) {
        fields.late = true
        this.deps.out(
          'dvitest: admitted late — a globalSetup or a test worker started before the queue admitted this run. The run goes on; please report it with your vitest version.',
        )
      }
      const a = await q.admit({
        dir: cfg.dir,
        budget: cfg.budget,
        heartbeatMs: cfg.heartbeatMs,
        maxWaitMs: cfg.maxWaitMs,
        pollMs: cfg.pollMs,
        small: ctx.small,
        fields,
        label: `vitest ${process.argv.slice(2).join(' ')}`.trim(),
        onLine: (l) => this.deps.out(l),
      })
      if (a.bypassed || a.aborted) return
      this.held = a
      // the workers, and any run they start, see that a slot is held for them
      process.env[HELD_ENV] = '1'
      this.markerSet = true
      if (a.slot === 'fast') this.cap(specs, files)
    } catch (e) {
      if (e instanceof Refusal) throw e
      this.sayOnce(`dvitest: queue unavailable (${e instanceof Error ? e.message : String(e)}) — running unqueued`)
    }
  }

  /** A fast-lane run gets at most FAST_WORKERS workers (and no more than it has files). */
  private cap(specs: readonly TestSpecification[], files: number): void {
    const n = Math.max(1, Math.min(files, FAST_WORKERS))
    for (const project of new Set(specs.map((s) => s.project))) {
      const config = project.config as { maxWorkers: number }
      if (typeof config.maxWorkers === 'number' && config.maxWorkers > n) {
        this.capped.push({ config, was: config.maxWorkers })
        config.maxWorkers = n
      }
    }
  }

  async onTestRunEnd(): Promise<void> {
    if (this.host.config.watch !== true || this.held === null) return
    // the pool starts the stops of this run's workers but does not await them; wait for them
    await new Promise((r) => setImmediate(r))
    await Promise.allSettled(this.deps.tracker.stops)
    this.release()
  }

  close(): void {
    this.release()
  }

  private release(): void {
    const held = this.held
    if (held === null) return
    this.held = null
    for (const c of this.capped.splice(0)) c.config.maxWorkers = c.was
    if (this.markerSet) {
      delete process.env[HELD_ENV]
      this.markerSet = false
    }
    this.startedBase = this.deps.tracker.started
    held.release()
  }
}

interface VitestLike extends RunHost {
  config: { watch: boolean; reporters: unknown[] }
  onClose: (fn: () => void) => void
}

/**
 * The queue as a vite plugin. `configureVitest` runs once per project, so the queue is added once
 * per vitest instance: the first dvitest plugin to see it wins.
 */
export function queuePlugin(opts: QueuePluginOptions = {}): { name: string; configureVitest: (ctx: { vitest: any }) => void } {
  return {
    name: 'dvitest:queue',
    configureVitest({ vitest }: { vitest: VitestLike }) {
      const g = globalThis as unknown as Globals
      g[HOOKED] ??= new WeakSet<object>()
      const hooked = g[HOOKED] as WeakSet<object>
      if (hooked.has(vitest)) return
      hooked.add(vitest)
      const run = new QueueRun(vitest, opts)
      vitest.config.reporters.push({
        onTestRunStart: (specs: readonly TestSpecification[]) => run.onTestRunStart(specs),
        onTestRunEnd: () => run.onTestRunEnd(),
      })
      vitest.onClose(() => run.close())
      process.once('exit', () => run.close())
    },
  }
}
