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
// WHEN IT RELEASES. At `vitest.onClose` (or at process exit): onTestRunEnd comes before the global
// teardown and before the workers have exited, so a release there would let the next run in while
// this one still uses the machine.
//
// THE HOLDER is the vitest main process: the lock lives as long as it does, and its death (a
// Ctrl-C, a SIGKILL) frees the slot at once.
//
// WATCH MODE IS NOT QUEUED. A watch run takes no slot: it prints one line, gets at most
// min(files, FAST_WORKERS) workers on EVERY run (a restart after a config edit makes a new
// QueueRun, which caps again), and writes one journal row per run with its file count and how
// long it ran, so its machine time can be counted. The policy runs ONCE per watch start, at the
// FIRST run of the start (a restart after a config edit is a new start), with `watch: true` and
// the files vitest resolved for that run: those come after every plugin's configureVitest, so a
// later plugin that changes the include is seen. (A glob in configureVitest ran before later
// plugins' hooks, and vitest cached it.) A refusal there throws before the globalSetup and before
// any worker, and then ends vitest with a non-zero exit (`vitest.exit(true)`, what its own `q` key
// does): a watcher keeps its server after a failed start, so a throw alone would leave a watcher
// that runs nothing. No later run of the start asks again. `--standalone` runs no test at its
// start, so its first run is a rerun a file edit started: a session already watching is never
// ended, so that run is ADMITTED with no policy call, and its row says `policy: "skipped"`. (A
// watcher that held a slot per rerun met three rounds of defects in one class: starts that overlap
// in one process. Taking watch out of the queue removes the class.) A bare `vitest` whose stdin is
// not a TTY resolves `watch` to false, so it is queued like `vitest run`.
//
// SEVERAL STARTS IN RUN MODE. The public API (vitest.runTestSpecifications /
// rerunTestSpecifications) and the UI's rerun button start a run while another runs or waits, and
// vitest calls its onTestRunStart before it waits for the running one. So a QueueRun waits at most
// ONCE at a time: a run that starts while another waits JOINS that wait (a run that is not small
// turns it into a wait for a normal slot); a run that starts while a normal slot is held shares
// it; a run that is not small never runs on the fast lane, so when only fast-0 is held it waits
// for a normal slot and fast-0 goes back once it has one. The slot goes back at close, whatever
// the runs did (a refused run, too). close() aborts the wait (admit's signal), and a start that
// finds its QueueRun closed after any await gives back what it got at once.
//
// THE MARKER. An admitted run sets DVITEST_QUEUE_HELD for its workers and the runs they start,
// also a vitest instance it starts in its own process (a globalSetup or a test that calls
// startVitest): such a run is nested and takes no slot. Its value names the slot: `normal`, or
// `fast` while a holder of this process is on the fast lane; a nested run under `fast` (or under
// a value it does not know) gets the fast lane's worker cap, so a fast-lane run cannot spend more
// of the machine through a run it starts. Only the QueueRun that is itself in the queue (it waits,
// or holds) reads the marker as its own: another start of the same QueueRun is not nested. The
// marker goes when the last holder of this process lets go. A vitest instance started through the
// API in a process that holds, for its own reasons, is nested too: nothing tells it from one a
// globalSetup started (a chosen trade; README).
//
// THE POLICY RUNS FIRST, whatever the queue's state: before the queue folder is checked, before
// the queue module (which carries a native module) is loaded, and for a nested run. No setting
// gets a run past a refusal; a refusal is journaled (ONE row, `refused: true`) whenever the queue
// folder is usable. In watch mode "first" is the watcher's start (above).
//
// A RUN OF NO TEST FILE (`--changed` with nothing changed, `related` with nothing related) runs
// nothing: it takes no slot and waits for none. It is journaled (`unqueued: true`, `specs: 0`).
import type { TestSpecification } from 'vitest/node'
import type { Admission } from './queue/admit.js'
// config.ts and record.ts load no native module, so they are safe to import before the queue is
// loaded
import { HELD_ENV, HELD_FAST, HELD_NORMAL, queueConfig, type QueueConfig, type QueueOptions } from './queue/config.js'
import { recordInherited, recordNoFiles, recordRefused, recordWatch, type Fields } from './queue/record.js'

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
   * The run is nested: an ancestor holds a slot for it (DVITEST_QUEUE_HELD) or dvitest started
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
   * (DVITEST_QUEUE_HELD or DVITEST_CHILD=1; `ctx.inherited`), a queue folder that is not usable
   * and a queue that cannot load, so no setting gets past a refusal. In watch mode it runs ONCE
   * per watch start, at its first run, with that run's files (`ctx.watch` is true): a refusal ends
   * vitest before any test runs; the later runs do not ask again. With `--standalone` the first
   * run is a rerun of a file edit: it is admitted with no call, and its row says
   * `policy: "skipped"`. A policy that has not answered after SEAM_MS admits the run.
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

/** How many workers dvitest pools started. One per process. */
export interface WorkerTracker {
  started: number
}

export interface RunHost {
  config: { watch: boolean; standalone?: boolean }
  /** Close the instance and end the process (vitest's own exit). */
  exit?: (force?: boolean) => Promise<void>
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
/** The QueueRuns of this process that hold a slot, and so set DVITEST_QUEUE_HELD. (Several copies
 *  of this module share the set, so a member is read through `heldSlot`, never a private field.) */
const HOLDERS = Symbol.for('dvitest.heldMarkerHolders')
/** Set by dvitest's first globalSetup (global-setup.ts). */
export const GLOBAL_SETUP_MARK = Symbol.for('dvitest.globalSetupRan')
const HOOKED = Symbol.for('dvitest.hooked')

type Globals = Record<symbol, unknown>

/** The process's worker tracker (on globalThis, so every copy of this module shares it). */
export function tracker(): WorkerTracker {
  const g = globalThis as unknown as Globals
  g[TRACKER] ??= { started: 0 } satisfies WorkerTracker
  return g[TRACKER] as WorkerTracker
}

interface Holder {
  heldSlot: () => string | null
}

function holders(): Set<Holder> {
  const g = globalThis as unknown as Globals
  g[HOLDERS] ??= new Set<Holder>()
  return g[HOLDERS] as Set<Holder>
}

/** The marker for what the holders of this process hold: `fast` while any of them is on the fast
 *  lane (the capped side), else `normal`; none when nothing is held. */
function setMarker(): void {
  const hs = holders()
  if (hs.size === 0) delete process.env[HELD_ENV]
  // a holder of another dvitest copy that cannot say what it holds counts as the fast lane
  else process.env[HELD_ENV] = [...hs].some((h) => typeof h.heldSlot !== 'function' || h.heldSlot() === 'fast') ? HELD_FAST : HELD_NORMAL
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

/** A watch run that started: when, and what its journal row gets. */
interface WatchRun {
  at: number
  cfg: QueueConfig | null
  inherited: boolean
  fields: Fields
}

const WATCH_LINE = `dvitest: watch mode is not queued — each run gets at most ${FAST_WORKERS} workers`

/** The admission of one START of a vitest instance: its runs, and its watch runs. */
export class QueueRun {
  private readonly deps: RunDeps
  private held: Admission | null = null
  /** The one wait in flight; a run that starts while it waits joins it. */
  private pending: Wait | null = null
  private closed = false
  /** This QueueRun entered the queue (it waited, or holds): a later start of it is not nested. */
  private queued = false
  private said = new Set<string>()
  /** The order check is made at the first admission of this start only: a later one comes after
   *  the workers of an earlier run of the same start, as it should. */
  private orderChecked = false
  /** The tracker's count when this start began: a worker started since started before the first
   *  admission. */
  private readonly startedBase: number
  /** Each project config this start capped, and its own worker count. */
  private capped = new Map<{ maxWorkers: number }, number>()
  /** Watch runs that started and have not ended, in order (vitest runs them one after another). */
  private watchRuns: WatchRun[] = []
  private lastWatchEnd = 0
  /** The policy of this watch start was asked (or skipped) at its first run. */
  private watchAsked = false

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
    if (this.closed) return
    const watch = this.host.config.watch === true
    // THE CAP ALWAYS APPLIES TO A WATCH RUN, before anything below can return
    if (watch) this.cap(specs)
    let cfg: QueueConfig
    try {
      cfg = queueConfig(this.opts.queue ?? {}, process.env)
    } catch (e) {
      this.unavailable(e)
      if (watch) this.watchStarted(null, false, {})
      return
    }
    const files = specs.length
    // the marker is a parent's, unless THIS QueueRun is in the queue (it set the marker for its
    // own workers, or it waits): another start of the same QueueRun is not nested in itself. A
    // different vitest instance that a holder started (a globalSetup or a test that calls
    // startVitest) IS nested, as a child process would be.
    const inherited = cfg.inherited && !this.queued
    const ctx: SeamContext = { files, small: files >= 1 && files <= SMALL_MAX, watch, inherited }
    const fields = await this.annotated(specs, ctx)
    // THE POLICY RUNS FIRST: before the queue folder, the queue module and the nested-run check,
    // so no setting gets a run past a refusal. In watch mode it runs ONCE, at the first run of
    // this start; no later run asks it again.
    if (!watch) await this.decide(specs, ctx, cfg, fields)
    else if (!this.watchAsked) {
      this.watchAsked = true
      await this.watchPolicy(specs, ctx, cfg, fields)
    }
    if (this.closed) return
    // a nested run under the fast lane (or under a marker it does not know) gets its cap
    if (!watch && inherited && cfg.nestedCap) this.cap(specs)
    if (watch) {
      this.watchStarted(cfg, inherited, fields)
      return
    }
    if (!cfg.enabled) {
      this.sayOnce(`dvitest: admission bypassed (${cfg.offReason}) — running unqueued`)
      return
    }
    if (inherited) {
      // an ancestor holds a slot for this run, or it is nested: take none, but be counted
      recordInherited(cfg.dir, cfg.budget, 'vitest', fields)
      return
    }
    if (files === 0) {
      // nothing to run (`--changed` with nothing changed, `related` with nothing related): it
      // waits for nothing and takes no slot, but is counted
      recordNoFiles(cfg.dir, cfg.budget, 'vitest', fields)
      return
    }
    let q: QueueModule
    try {
      q = await this.deps.loadQueue()
    } catch (e) {
      this.unavailable(e)
      return
    }
    this.queued = true
    try {
      await this.admitOnce(q, cfg, specs, ctx, fields)
    } catch (e) {
      this.unavailable(e)
    }
  }

  /** The journal fields of a run: annotate's (bounded; an error is named), and the file count. */
  private async annotated(specs: readonly TestSpecification[], ctx: SeamContext): Promise<Fields> {
    const fields: Fields = {}
    const { annotate } = this.opts
    if (annotate !== undefined) {
      try {
        Object.assign(fields, plainFields(await bounded(() => annotate(specs, ctx), this.deps.seamMs)))
      } catch (e) {
        fields.annotateError = errorKind(e)
      }
    }
    fields.specs = ctx.files
    return fields
  }

  /** Ask the policy (bounded). A refusal is journaled (ONE row, whenever the folder is usable)
   *  and thrown; anything else, a throw or no answer too, admits the run. */
  private async decide(specs: readonly TestSpecification[], ctx: SeamContext, cfg: QueueConfig | null, fields: Fields): Promise<void> {
    const { policy } = this.opts
    if (policy === undefined) return
    let d: Decision | undefined
    try {
      d = await bounded(() => policy(specs, ctx), this.deps.seamMs)
    } catch (e) {
      fields.policyError = errorKind(e)
      if (e instanceof SeamTimeout) this.deps.out(`dvitest: the queue policy did not answer in ${this.deps.seamMs} ms — the run is admitted`)
    }
    if (d !== undefined && d !== null && typeof d === 'object' && typeof d.refuse === 'string') {
      // journaled whenever the folder is usable (recordRefused writes nothing to a relative one)
      if (cfg?.enabled === true) recordRefused(cfg.dir, cfg.budget, 'vitest', d.refuse, fields, ctx.inherited, ctx.watch)
      throw new Refusal(d.refuse)
    }
  }

  /**
   * THE POLICY OF A WATCH START, at its first run. A refusal is journaled (one row, `refused: true,
   * watch: true`) and thrown before the globalSetup and any worker; then vitest is ended, as its
   * own `q` key ends it: a watcher keeps its server after a failed start, and would run nothing.
   * A standalone start's first run is a rerun of a file edit in a session already watching: it is
   * admitted with no call, and its row says `policy: "skipped"`.
   */
  private async watchPolicy(specs: readonly TestSpecification[], ctx: SeamContext, cfg: QueueConfig, fields: Fields): Promise<void> {
    if (this.opts.policy === undefined) return
    if (this.host.config.standalone === true) {
      fields.policy = 'skipped'
      return
    }
    try {
      await this.decide(specs, ctx, cfg, fields)
    } catch (e) {
      if (e instanceof Refusal && this.host.exit !== undefined) {
        // after the throw has reached vitest, which prints it; the exit code is the refusal's
        // whatever path the throw took
        setTimeout(() => {
          process.exitCode = 1
          void this.host.exit?.(true)
        }, 0)
      }
      throw e
    }
  }

  /** A watch run goes on unqueued; its row is written at its end, with how long it ran. */
  private watchStarted(cfg: QueueConfig | null, inherited: boolean, fields: Fields): void {
    this.sayOnce(WATCH_LINE)
    this.watchRuns.push({ at: Date.now(), cfg, inherited, fields })
  }

  /** Hold this start's one slot for this run: share a held normal slot, join the wait in flight,
   *  or start the wait. Returns when a slot is held, or when none will be (bypassed, closed). */
  private async admitOnce(q: QueueModule, cfg: QueueConfig, specs: readonly TestSpecification[], ctx: SeamContext, fields: Fields): Promise<void> {
    let waited = false
    for (;;) {
      if (this.closed) return
      const held = this.held
      if (held !== null && (held.slot !== 'fast' || ctx.small)) {
        // share it; a small run on the fast lane gets the fast lane's worker cap
        if (held.slot === 'fast') this.cap(specs)
        return
      }
      // nothing held, or only the fast lane and this run is not small: it waits for a normal slot
      let w = this.pending
      if (w === null) {
        if (waited) {
          // the wait ended with no slot (bypassed, the queue failed): the run goes on unqueued,
          // and a run that is not small keeps no fast-lane cap
          if (held !== null) this.uncap()
          return
        }
        w = this.startWait(null, q, cfg, ctx, fields)
      } else if (w.small && !ctx.small) {
        // the wait becomes a wait for a normal slot, and the runs already in it wait on with it
        w.ctl.abort()
        w = this.startWait(w, q, cfg, ctx, fields)
      }
      await w.done
      waited = true
    }
  }

  /** Start THE wait, after `prior` (a wait it replaces) has settled. */
  private startWait(prior: Wait | null, q: QueueModule, cfg: QueueConfig, ctx: SeamContext, fields: Fields): Wait {
    const ctl = new AbortController()
    const w: Wait = { ctl, small: ctx.small, done: Promise.resolve() }
    const after = prior === null ? Promise.resolve() : prior.done
    w.done = after
      .then(() => (ctl.signal.aborted || this.closed ? undefined : this.wait(q, cfg, ctx, fields, ctl.signal)))
      .finally(() => {
        if (this.pending === w) this.pending = null
      })
    this.pending = w
    return w
  }

  private async wait(q: QueueModule, cfg: QueueConfig, ctx: SeamContext, fields: Fields, signal: AbortSignal): Promise<void> {
    if (!this.orderChecked) {
      this.orderChecked = true
      if (this.deps.globalSetupRan() || this.deps.tracker.started > this.startedBase) {
        fields.late = true
        this.deps.out(
          'dvitest: admitted late — a globalSetup or a test worker started before the queue admitted this run. The run goes on; please report it with your vitest version.',
        )
      }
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
    const fast = this.held
    this.held = a
    if (a.slot !== 'fast') this.uncap()
    // the workers, and any run they start, see that a slot is held for them, and which kind
    holders().add(this)
    setMarker()
    // a run that is not small has its normal slot: the fast lane goes back now
    if (fast !== null) fast.release()
  }

  /** The kind of slot this QueueRun holds; null when none. */
  heldSlot(): string | null {
    return this.held?.slot ?? null
  }

  /** At most FAST_WORKERS workers (and no more than the run has files) for each project of the
   *  run, from the project's own count, whatever an earlier run of this start set. */
  private cap(specs: readonly TestSpecification[]): void {
    const n = Math.max(1, Math.min(specs.length, FAST_WORKERS))
    for (const project of new Set(specs.map((s) => s.project))) {
      const config = project.config as { maxWorkers: number }
      if (typeof config.maxWorkers !== 'number') continue
      const own = this.capped.get(config) ?? config.maxWorkers
      this.capped.set(config, own)
      config.maxWorkers = Math.min(own, n)
    }
  }

  private uncap(): void {
    for (const [config, own] of this.capped) config.maxWorkers = own
    this.capped.clear()
  }

  async onTestRunEnd(): Promise<void> {
    // run mode: nothing here; the slot goes back at close, after the teardown and the workers
    const r = this.watchRuns.shift()
    if (r === undefined) return
    const end = Date.now()
    // a run that started while another ran waited for that one's end: time it from there
    const from = Math.max(r.at, this.lastWatchEnd)
    this.lastWatchEnd = end
    if (r.cfg?.enabled === true) recordWatch(r.cfg.dir, r.cfg.budget, r.inherited ? 'vitest:inherited' : 'vitest', r.at, end - from, r.fields)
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
    this.uncap()
    holders().delete(this)
    // the marker goes with the last holder of this process, and follows what the others hold
    setMarker()
    held.release()
  }
}

interface VitestLike extends RunHost {
  config: { watch: boolean; standalone?: boolean; reporters: unknown[] }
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
      // a restart (a config edit) happens only in watch mode, which admits nothing, so the
      // globalSetup mark of the earlier start is never read again
      if (prior !== undefined) prior.run.close()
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
