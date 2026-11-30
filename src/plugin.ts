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
//
// ONE SLOT PER PROCESS, ONE WAIT PER PROCESS. vitest calls a run's onTestRunStart BEFORE it marks
// the run as running, so in watch mode a key or a file save starts a second run while the first
// one still waits for a slot (and a config edit closes the start while it waits). So the wait
// belongs to the QueueRun, not to a run: a run that starts while another waits JOINS that wait (a
// run that is not small turns it into a wait for a normal slot, since it must never take the fast
// lane), and the slot goes back when the LAST run that started has ended. close() aborts the wait
// (admit's signal); a start that finds its QueueRun closed after any await gives back what it got
// at once and never sets the held marker; and a release removes the marker only when this run
// set it, never one a newer run set.
//
// THE POLICY RUNS FIRST, whatever the queue's state: before the queue folder is checked, before
// the queue module (which carries a native module) is loaded, and for a nested run. No setting
// gets a run past a refusal; a refusal is journaled (ONE row, `refused: true`) whenever the queue
// folder is usable.
import type { TestSpecification } from 'vitest/node'
import type { Admission } from './queue/admit.js'
// config.ts and record.ts load no native module, so they are safe to import before the queue is
// loaded
import { HELD_ENV, queueConfig, type QueueConfig, type QueueOptions } from './queue/config.js'
import { recordInherited, recordRefused, type Fields } from './queue/record.js'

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
  /**
   * The run is nested: an ancestor holds a slot for it (DVITEST_QUEUE_HELD=1) or dvitest started
   * it (DVITEST_CHILD=1). It takes no slot of its own. A policy that refuses big runs can let a
   * nested run in, so a parent's test that starts vitest does not fail.
   */
  inherited: boolean
}

/**
 * The public seam for a project's own rules. Both are optional. A seam that throws never fails
 * the run: the run is admitted, and the journal row names the kind of error.
 */
export interface QueueSeam {
  /**
   * Extra fields for both journal rows of this run. A field of the queue's own is never replaced.
   * It may return a promise; it is awaited for at most SEAM_MS.
   */
  annotate?: (specs: readonly TestSpecification[], ctx: SeamContext) => Fields | undefined | Promise<Fields | undefined>
  /**
   * Admit the run, or refuse it: a refused run does not run, prints the message, and is journaled
   * as refused. It runs for every run whatever the queue's state: also a nested run
   * (DVITEST_QUEUE_HELD=1 or DVITEST_CHILD=1; `ctx.inherited`), a queue folder that is not usable
   * and a queue that cannot load, so no setting gets past a refusal. A policy that has not
   * answered after SEAM_MS admits the run.
   */
  policy?: (specs: readonly TestSpecification[], ctx: SeamContext) => Decision | Promise<Decision>
}

/**
 * How long the queue waits for `annotate` or `policy`. Past it the run is admitted (the queue
 * fails open) and the journal row names `TimeoutError`: a seam that never answers must not hang
 * the run with no line.
 */
export const SEAM_MS = 5000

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
  /** How long to wait for a seam function (SEAM_MS). */
  seamMs: number
}

const TRACKER = Symbol.for('dvitest.workers')
/** Which QueueRun set the held marker (DVITEST_QUEUE_HELD) in this process. */
const MARKER_OWNER = Symbol.for('dvitest.heldMarkerOwner')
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

class SeamTimeout extends Error {
  constructor() {
    super('the seam did not answer in time')
    this.name = 'TimeoutError'
  }
}

/** The seam's answer, or a SeamTimeout after `ms`. A sync throw rejects the same way. */
async function bounded<T>(call: () => T | Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      Promise.resolve().then(call),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new SeamTimeout()), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** Only plain values from annotate: the journal is JSON lines. */
function plainFields(v: unknown): Fields {
  if (v === null || typeof v !== 'object') return {}
  const out: Fields = {}
  for (const [k, x] of Object.entries(v)) {
    if (x === null || typeof x === 'string' || typeof x === 'boolean' || (typeof x === 'number' && Number.isFinite(x))) out[k] = x
  }
  return out
}

/** The one wait of a QueueRun. `small` is what it waits for; `done` settles when it ends. */
interface Wait {
  ctl: AbortController
  small: boolean
  done: Promise<void>
}

/** The admission of one START of a vitest instance: its runs, and its watch reruns. */
export class QueueRun {
  private readonly deps: RunDeps
  private held: Admission | null = null
  /** The one wait in flight; a run that starts while it waits joins it. */
  private pending: Wait | null = null
  /** Watch mode: runs that started (and were not refused) and have not ended. The slot goes
   *  back at the end of the last one. */
  private active = 0
  private closed = false
  private said = new Set<string>()
  private firstRun = true
  /** The tracker's count at the end of the last run (or at the start of this vitest start): a
   *  worker started since is a worker of this run. */
  private startedBase: number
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
      seamMs: deps.seamMs ?? SEAM_MS,
    }
    // a restarted watcher (a config edit) makes a new QueueRun; workers of the earlier start
    // are not workers of its first run
    this.startedBase = this.deps.tracker.started
  }

  private sayOnce(line: string): void {
    if (this.said.has(line)) return
    this.said.add(line)
    this.deps.out(line)
  }

  private unavailable(e: unknown): void {
    this.sayOnce(`dvitest: queue unavailable (${e instanceof Error ? e.message : String(e)}) — running unqueued`)
  }

  async onTestRunStart(specs: readonly TestSpecification[]): Promise<void> {
    const first = this.firstRun
    this.firstRun = false
    if (this.closed) return
    this.active++
    try {
      await this.start(specs, first)
    } catch (e) {
      // a refused run does not run, so vitest calls no onTestRunEnd for it
      this.active = Math.max(0, this.active - 1)
      throw e
    }
  }

  private async start(specs: readonly TestSpecification[], first: boolean): Promise<void> {
    let cfg: QueueConfig
    try {
      cfg = queueConfig(this.opts.queue ?? {}, process.env)
    } catch (e) {
      this.unavailable(e)
      return
    }
    const files = specs.length
    const ctx: SeamContext = { files, small: files >= 1 && files <= SMALL_MAX, watch: this.host.config.watch === true, inherited: cfg.inherited }
    const fields: Fields = {}
    const { annotate, policy } = this.opts
    if (annotate !== undefined) {
      try {
        Object.assign(fields, plainFields(await bounded(() => annotate(specs, ctx), this.deps.seamMs)))
      } catch (e) {
        fields.annotateError = errorKind(e)
      }
    }
    fields.specs = files
    // THE POLICY RUNS FIRST: before the queue folder, the queue module and the nested-run check,
    // so no setting gets a run past a refusal
    if (policy !== undefined) {
      let d: Decision | undefined
      try {
        d = await bounded(() => policy(specs, ctx), this.deps.seamMs)
      } catch (e) {
        fields.policyError = errorKind(e)
        if (e instanceof SeamTimeout) this.deps.out(`dvitest: the queue policy did not answer in ${this.deps.seamMs} ms — the run is admitted`)
      }
      if (d !== undefined && d !== null && typeof d === 'object' && typeof d.refuse === 'string') {
        // journaled whenever the folder is usable (recordRefused writes nothing to a relative one)
        if (cfg.enabled) recordRefused(cfg.dir, cfg.budget, 'vitest', d.refuse, fields, cfg.inherited)
        throw new Refusal(d.refuse)
      }
    }
    if (this.closed) return
    if (!cfg.enabled) {
      this.sayOnce(`dvitest: admission bypassed (${cfg.offReason}) — running unqueued`)
      return
    }
    if (cfg.inherited) {
      // an ancestor holds a slot for this run, or it is nested: take none, but be counted
      recordInherited(cfg.dir, cfg.budget, 'vitest', fields)
      return
    }
    let q: QueueModule
    try {
      q = await this.deps.loadQueue()
    } catch (e) {
      this.unavailable(e)
      return
    }
    try {
      await this.admitOnce(q, cfg, specs, ctx, fields, first)
    } catch (e) {
      this.unavailable(e)
    }
  }

  /** Hold the process's one slot for this run: share the held one, join the wait in flight, or
   *  start the wait. Returns when a slot is held, or when no slot will be (bypassed, closed). */
  private async admitOnce(q: QueueModule, cfg: QueueConfig, specs: readonly TestSpecification[], ctx: SeamContext, fields: Fields, first: boolean): Promise<void> {
    let waited = false
    for (;;) {
      if (this.closed) return
      if (this.held !== null) {
        if (this.held.slot === 'fast') this.cap(specs)
        return
      }
      let w = this.pending
      if (w === null) {
        // a wait this run was in has ended with no slot (bypassed, the queue failed): go on
        if (waited) return
        w = this.startWait(null, q, cfg, ctx, fields, first)
      } else if (w.small && !ctx.small) {
        // a run that is not small never takes the fast lane: the wait becomes a wait for a
        // normal slot, and the runs already in it wait on with it
        w.ctl.abort()
        w = this.startWait(w, q, cfg, ctx, fields, first)
      }
      await w.done
      waited = true
    }
  }

  /** Start THE wait, after `prior` (a wait it replaces) has settled. */
  private startWait(prior: Wait | null, q: QueueModule, cfg: QueueConfig, ctx: SeamContext, fields: Fields, first: boolean): Wait {
    const ctl = new AbortController()
    const w: Wait = { ctl, small: ctx.small, done: Promise.resolve() }
    const after = prior === null ? Promise.resolve() : prior.done
    w.done = after
      .then(() => (ctl.signal.aborted || this.closed ? undefined : this.wait(q, cfg, ctx, fields, first, ctl.signal)))
      .finally(() => {
        if (this.pending === w) this.pending = null
      })
    this.pending = w
    return w
  }

  private async wait(q: QueueModule, cfg: QueueConfig, ctx: SeamContext, fields: Fields, first: boolean, signal: AbortSignal): Promise<void> {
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
      signal,
    })
    if (a.bypassed || a.aborted) return
    // won after it was replaced or closed: give it back at once, and set nothing
    if (signal.aborted || this.closed) {
      a.release()
      return
    }
    this.held = a
    // the workers, and any run they start, see that a slot is held for them
    process.env[HELD_ENV] = '1'
    ;(globalThis as unknown as Globals)[MARKER_OWNER] = this
    this.markerSet = true
  }

  /** A fast-lane run gets at most FAST_WORKERS workers (and no more than it has files). */
  private cap(specs: readonly TestSpecification[]): void {
    const n = Math.max(1, Math.min(specs.length, FAST_WORKERS))
    for (const project of new Set(specs.map((s) => s.project))) {
      const config = project.config as { maxWorkers: number }
      if (typeof config.maxWorkers === 'number' && config.maxWorkers > n) {
        this.capped.push({ config, was: config.maxWorkers })
        config.maxWorkers = n
      }
    }
  }

  async onTestRunEnd(): Promise<void> {
    if (this.host.config.watch !== true) return
    this.active = Math.max(0, this.active - 1)
    // a run that started while this one ran (or waited) shares the slot: it goes back at the end
    // of the last one
    if (this.active > 0) return
    if (this.held === null) {
      // a run that held no slot (bypassed, inherited, queue unavailable): its workers are not
      // workers of the next run
      this.startedBase = this.deps.tracker.started
      return
    }
    // the pool starts the stops of this run's workers but does not await them; wait for them
    await new Promise((r) => setImmediate(r))
    await Promise.allSettled(this.deps.tracker.stops)
    if (this.active > 0) return
    this.release()
  }

  /** The end of this start: the wait in flight is aborted, and the slot given back. */
  close(): void {
    this.closed = true
    this.pending?.ctl.abort()
    this.release()
  }

  private release(): void {
    const held = this.held
    if (held === null) return
    this.held = null
    for (const c of this.capped.splice(0)) c.config.maxWorkers = c.was
    if (this.markerSet) {
      // never a marker a newer run set
      const g = globalThis as unknown as Globals
      if (g[MARKER_OWNER] === this) {
        delete process.env[HELD_ENV]
        g[MARKER_OWNER] = undefined
      }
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

/** What the plugin added to one vitest instance: the config of the start it hooked, and its run. */
interface Hooked {
  config: object
  run: QueueRun
}

/**
 * The queue as a vite plugin. `configureVitest` runs once per project, so the queue is added once
 * per START of a vitest instance: the first dvitest plugin to see it wins.
 *
 * A START, not an instance: on a config-file edit, vitest restarts in the same process with the
 * same Vitest object. Its close() runs the onClose hooks (the slot, if held, is given back), it
 * then resolves a NEW config object, calls configureVitest again and builds its reporters from
 * the new config. So the guard is keyed on `vitest.config`, and a new start gets a new QueueRun
 * and a new reporter. The onClose and exit hooks are registered once per instance and close the
 * CURRENT run; closing a run twice is harmless.
 */
export function queuePlugin(opts: QueuePluginOptions = {}): { name: string; configureVitest: (ctx: { vitest: any }) => void } {
  return {
    name: 'dvitest:queue',
    configureVitest({ vitest }: { vitest: VitestLike }) {
      const g = globalThis as unknown as Globals
      g[HOOKED] ??= new WeakMap<object, Hooked>()
      const hooked = g[HOOKED] as WeakMap<object, Hooked>
      const prior = hooked.get(vitest)
      if (prior?.config === vitest.config) return
      if (prior !== undefined) {
        prior.run.close()
        // the globalSetup of the earlier start ran; the new start runs its own after admission
        ;(globalThis as unknown as Globals)[GLOBAL_SETUP_MARK] = false
      }
      const run = new QueueRun(vitest, opts)
      hooked.set(vitest, { config: vitest.config, run })
      vitest.config.reporters.push({
        onTestRunStart: (specs: readonly TestSpecification[]) => run.onTestRunStart(specs),
        onTestRunEnd: () => run.onTestRunEnd(),
      })
      if (prior !== undefined) return
      vitest.onClose(() => hooked.get(vitest)?.run.close())
      process.once('exit', () => hooked.get(vitest)?.run.close())
    },
  }
}
