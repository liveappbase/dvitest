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
// this one still uses the machine. The slot goes back there; its hold row (and a remote run's row)
// is written once vitest has closed, or at the exit hook if that comes first, because vitest sets
// the exit status after its onClose hooks (a teardown that threw) and after a merge's end (a coverage
// merge that threw). A process killed in between frees its slot and writes no row.
//
// THE HOLDER is the vitest main process: the lock lives as long as it does, and its death (a
// Ctrl-C, a SIGKILL) frees the slot at once.
//
// WATCH MODE IS NOT QUEUED. A watch run takes no slot: it prints one line, gets at most
// min(files, FAST_WORKERS) workers on EVERY run (a restart after a config edit makes a new
// QueueRun, which caps again), and writes one journal row per run with its file count and how
// long it ran, so its machine time can be counted. WATCH MODE MAKES NO POLICY CALL: not at the
// first run, a rerun, a restart or a `--standalone` start; every watch row says
// `policy: "skipped"`. So a session that types `vitest --watch` is not refused: it runs
// unqueued, capped and journaled. (A watcher that held a slot per rerun met three rounds of
// defects in one class, starts that overlap in one process; a watcher that asked the policy met
// four more, all about timing between vitest's run starts. Taking watch out of the queue and out
// of the policy removes both classes.) A bare `vitest` whose stdin is not a TTY resolves `watch`
// to false, so it is queued, and asks the policy, like `vitest run`.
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
// a value it does not know) gets the fast lane's worker cap: each nested run under the fast lane
// is capped at FAST_WORKERS workers. The cap holds no slot, so no release undoes it: the next run
// of the same start that holds no slot gets the project's own count back first. Only the
// QueueRun that is itself in the queue (it waits, or holds) reads the marker as its own: another
// start of the same QueueRun is not nested. The marker goes when the last holder of this process
// lets go. A vitest instance started through the API in a process that holds, for its own
// reasons, is nested too: nothing tells it from one a globalSetup started (a chosen trade;
// README).
//
// THE POLICY RUNS FIRST in run mode, whatever the queue's state: before the queue's settings are
// read, before the queue folder is checked, before the queue module (which carries a native module) is loaded, and for a
// nested run. No setting gets a run past a refusal; a refusal is journaled (ONE row,
// `refused: true`) whenever the settings can be read and the queue folder is usable. A queue
// folder that is given is used with no HOME too; with no HOME, no home folder and no queue folder
// given, the queue is off and says so, and a refusal still stands.
//
// A RUN OF NO TEST FILE (`--changed` with nothing changed, `related` with nothing related) runs
// nothing: it takes no slot and waits for none. It is journaled (`unqueued: true`, `specs: 0`).
//
// A REMOTE RUN (remote/start.ts): when a run goes to a target, configureVitest asks the policy (with
// the target in its context) before anything is sent, and on a result points vitest at it as a
// merge. This start then takes NO slot here (the target's own queue admitted the run there), and
// writes ONE row, `remote: <target>`, when the merge ends; the merge end also checks that vitest
// did merge (no globalSetup ran, no worker started), and says so when it did not. In the target
// role (DVITEST_ROLE=target), the run prints `dvitest: started <run>` once it is admitted: the
// sending side moves a run to another target only before that line; and `dvitest: ended <run>` once
// at close, AFTER its slot was given back, so the sending side can time the run there.
//
// HOW THE RUN ENDED goes on the hold row (`dvitest.result`, given to the slot's release). PER HOLD:
// the worst of the runs that ended while the slot was held (failed > interrupted > passed; an
// unhandled error is a failure unless the config ignores them). The fast lane given back at the swap
// to a normal slot takes the runs that ended under it (none: no result), and the normal hold starts
// afresh; the count of runs started and not ended carries over. At the LAST release (close) a run
// still going is `interrupted`, and the exit status is folded in, because vitest sets it after the
// run's end (a failed coverage threshold): 130 or another signal's code (Ctrl-C in `vitest run`
// exits with no run end at all) is `interrupted`, any other non-zero status `failed`, except the 1
// vitest itself sets for an interrupted run (status 1 only). A remote run's row gets the merge's
// result the same way (a target exit code that is not 0 with a passed report, or a final exit
// status that is not 0, is `failed`).
//
// THE FILES OF THE RUNS go on the same rows, per hold too (run-files.ts): each run's end gives its
// test modules and errors, checked against the files its own start had; a run whose own admission
// held no slot (bypassed, unqueued) gives them to no row. OVERLAP MEANS UNKNOWN: a run that ENTERS
// its start (counted from the reporter entry, before annotate or the policy) while another run of
// this start is starting or open (only the API or the UI does that, never `vitest run`) makes every
// end unknown, a start that is then refused too; the mark is cleared only when nothing is starting
// or open. Those ends give their holds no files, and their errors name nothing. PLACEHOLDER MODULES
// MEAN UNKNOWN: under `experimental.preParse` or browser mode (any project) vitest registers modules
// no worker made, so no run's end gives files (run-files.ts, placeholderModules); its errors count
// as usual. The fast lane given back takes the files of the runs that ended under
// it; the LAST row's files are fixed at its unlock, and a run still open then leaves them unknown.
// A remote row gets the merge's, under the same rules.
import { constants as osConstants } from 'node:os'
import type { TestSpecification } from 'vitest/node'
import type { Admission, RunEnd } from './queue/admit.js'
import type { Slot } from './queue/lock.js'
// config.ts and record.ts load no native module, so they are safe to import before the queue is
// loaded
import { HELD_ENV, HELD_FAST, HELD_NORMAL, heldState, queueConfig, type QueueConfig, type QueueOptions } from './queue/config.js'
import { recordAdmit, recordInherited, recordNoFiles, recordRefused, recordWatch, type Fields, type FileFacts, type LimitFacts, type RunResult } from './queue/record.js'
import { checkRemoteOptions } from './remote/config.js'
import { writeModules } from './remote/modules.js'
import { routeStart } from './remote/start.js'
import type { RemoteOptions } from './remote/types.js'
import { HoldFiles, placeholderModules, runFilesOf, type RunFiles } from './run-files.js'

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
  /**
   * The run is nested: an ancestor holds a slot for it (DVITEST_QUEUE_HELD) or dvitest started
   * it (DVITEST_CHILD=1). It takes no slot of its own. A policy that refuses big runs can let a
   * nested run in, so a parent's test that starts vitest does not fail.
   */
  inherited: boolean
  /**
   * The target the run would go to, when it would leave this machine (remote runs). The policy is
   * asked BEFORE anything is sent, so a refusal keeps the run from leaving: a refused run does not
   * run at all.
   */
  target?: string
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
   * and a queue that cannot load, so no setting gets past a refusal. It is never asked in watch
   * mode: a watch run is unqueued and capped, and its row says `policy: "skipped"`. A policy that
   * has not answered after SEAM_MS admits the run.
   */
  policy?: (specs: readonly TestSpecification[], ctx: SeamContext) => Decision | Promise<Decision>
}

/**
 * How long the queue waits for `annotate` or `policy`. Past it the run is admitted (the queue
 * fails open) and the journal row names `TimeoutError`: a seam that never answers must not hang
 * the run with no line.
 */
export const SEAM_MS = 5000

export interface QueuePluginOptions extends QueueSeam, RemoteOptions {
  queue?: QueueOptions
}

/** How many workers dvitest pools started. One per process. */
export interface WorkerTracker {
  started: number
}

export interface RunHost {
  /** `root`: the vitest root, which the run's test files are named from (run-files.ts);
   *  `experimental.preParse` and `browser.enabled` mean no file facts (placeholderModules). */
  config: { watch: boolean; dangerouslyIgnoreUnhandledErrors?: boolean; root?: string }
  /** vitest's projects: one in browser mode means no file facts. */
  projects?: readonly unknown[]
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
  /** The admission's clock. */
  now: () => number
  /** In the target role, says `dvitest: ended <run>` (sayEnded); called at close, after the release. */
  sayEnded: () => void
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

/** A run that never runs here and that no target takes: vitest prints the line, and the run does
 *  not run. */
class Nowhere extends Error {
  constructor(line: string) {
    super(line)
    this.name = 'Nowhere'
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

/** A run that went to a target, as this start merges it. */
export interface RemoteMark {
  target: string
  /** From the route decision to the result here. */
  resultMs: number
  /** From the hand-off to the target to the run's start there. */
  waitMs?: number
  /** The route's wait before it sent the run (no healthy target, then one came back). */
  routeWaitMs?: number
  /** The exit code of vitest on the target. */
  rc: number
  /** The route rule that sent the run (preferFiles, neverLocal), for the row. */
  routedBy?: string
  /** The run's own time on the target, from its `started` line to its `ended` line (run.ts). */
  runMs?: number
  /** The limit facts of the run and of its send (record.ts). */
  limit?: LimitFacts
  fields: Fields
  cfg: QueueConfig | null
  written: boolean
  /** The merge's end, once seen (or at close, with no reason): what the row's result is read from;
   *  `files` only from the merge's own end (its modules). */
  end?: { reason?: string; errors?: readonly unknown[]; files?: RunFiles; redirectFailed: boolean }
  /** The files the merge started with (its onTestRunStart). */
  specs?: readonly TestSpecification[]
}

const WATCH_LINE = `dvitest: watch mode is not queued — each run gets at most ${FAST_WORKERS} workers`

/** How a run of this machine ended (`error` is a remote run's only). */
type Ended = Exclude<RunResult, 'error'>
const RANK: Record<Ended, number> = { passed: 0, interrupted: 1, failed: 2 }
/** The worse of two results (failed > interrupted > passed); null is none. */
const worse = (a: Ended | null, b: Ended | null): Ended | null => (a === null ? b : b === null ? a : RANK[b] > RANK[a] ? b : a)

/** An exit status as a number: an unset one is 0, one that is not a number is 1 (a failure). */
function exitStatus(code: unknown): number {
  if (code === undefined || code === null) return 0
  const n = Number(code)
  return Number.isInteger(n) ? n : 1
}

const SIGNALS = new Set<number>(Object.values(osConstants.signals))
/** 128 + a signal's number: the status of a run a signal stopped (Ctrl-C: 130). */
const bySignal = (n: number): boolean => n > 128 && SIGNALS.has(n - 128)

/** A hold's end for its release: the result and the files; undefined when there is neither. */
function holdEnd(result: Ended | null, files: FileFacts | undefined): RunEnd | undefined {
  const { files: fileStates, ...errors } = files ?? {}
  const end: RunEnd = { ...(result === null ? {} : { result }), ...(fileStates === undefined ? {} : { fileStates }), ...errors }
  return Object.keys(end).length === 0 ? undefined : end
}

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
  /** This start's run went to a target (remote.ts): it takes no slot here, and the merge of its
   *  result is not admitted. Its ONE journal row is written when the merge ends. */
  private remote: RemoteMark | null = null
  /** Why this start's run stays here although it was to go to a target (the send check). */
  private stayedHere: string | null = null
  /** What the route saw of its limited targets (remote/start.ts), read when a row is written. */
  private limits: () => LimitFacts | undefined = () => undefined
  /** The slot the route took for this run (remote/start.ts), and how long the route waited for it:
   *  the first admission takes it instead of a slot of its own; close() gives it back if none did. */
  private kept: { slot: Slot; waitedMs: number; since?: number } | null = null
  /** When the route began this run's wait: the first admission counts its wait from there. */
  private since: number | null = null
  private readonly closing = new AbortController()
  /** Runs of this start that started (run mode, past the policy) and have not ended. */
  private runsOpen = 0
  /** Starts that entered onTestRunStart and have not returned (annotate, the policy, the wait). */
  private starting = 0
  /** A start entered while another run was starting or open, and they have not all ended (or been
   *  refused): OVERLAP MEANS UNKNOWN. */
  private overlap = false
  /** The worst end of the runs that ended while the current slot was held. */
  private holdWorst: Ended | null = null
  /** The files of the runs that ended while the current slot was held (run-files.ts). */
  private holdFiles = new HoldFiles()
  /** The runs of this start that started (counted, past their admission) and have not ended, with
   *  the files each started with and whether its own admission held a slot. With one run open, an
   *  end is that run's; with more, the ends are unknown (overlap), so which one an end takes does
   *  not matter. */
  private readonly runStarts: { specs: readonly TestSpecification[]; slotted: boolean }[] = []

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
      now: deps.now ?? Date.now,
      sayEnded: deps.sayEnded ?? (() => sayEnded()),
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
    // A START IS STARTING FROM THE REPORTER ENTRY: a run that enters while another is starting or
    // open overlaps it, however late its annotate or policy resolves
    if (this.starting + this.runsOpen > 0) this.overlap = true
    this.starting += 1
    try {
      // a counted run's files are kept once its start is done (admitted or not): the order of these
      // is the order vitest runs them in, and a run that waited is not put before one that did not
      const run = await this.startRun(specs)
      if (run !== null) this.runStarts.push({ specs, slotted: run.slotted })
    } finally {
      // a start that is refused or not counted clears its mark too
      this.starting -= 1
      this.clearOverlap()
      this.dropKept()
    }
  }

  /** The overlap ends when no run is starting or open. */
  private clearOverlap(): void {
    if (this.starting === 0 && this.runsOpen === 0) this.overlap = false
  }

  /** A run's start. Null when the run is not counted; else it goes on, ends in onTestRunEnd, and
   *  `slotted` says whether its own admission held a slot (won or shared one). */
  private async startRun(specs: readonly TestSpecification[]): Promise<{ slotted: boolean } | null> {
    if (this.closed) return null
    // A REMOTE RUN: this start only merges the target's result. No slot, no policy: the policy was
    // asked before the run left, and the slot was taken in the target's queue. The files it merges
    // are kept for its row
    if (this.remote !== null) {
      this.remote.specs ??= specs
      return null
    }
    if (this.host.config.watch === true) {
      await this.watchRun(specs)
      return null
    }
    const files = specs.length
    // a fast lane the route kept is no admission for a run that is not small: it goes back as soon
    // as that is known, and the run waits for a normal slot (a kept slot is never a bypass, so
    // index -1 is the fast lane)
    if (this.kept?.slot.index === -1 && !(files >= 1 && files <= SMALL_MAX)) {
      // a fast lane won in the route's wait: the normal admission keeps that wait's bound
      if (this.kept.since !== undefined) this.since = this.kept.since
      this.dropKept()
    }
    // the marker is a parent's, unless THIS QueueRun is in the queue (it set the marker for its
    // own workers, or it waits): another start of the same QueueRun is not nested in itself. A
    // different vitest instance that a holder started (a globalSetup or a test that calls
    // startVitest) IS nested, as a child process would be.
    const held = heldState(process.env)
    const inherited = held.inherited && !this.queued
    const ctx: SeamContext = { files, small: files >= 1 && files <= SMALL_MAX, inherited }
    const fields = await this.annotated(specs, ctx)
    if (this.stayedHere !== null) fields.stayedHere = this.stayedHere
    // THE POLICY RUNS FIRST: before the queue's settings (which can throw), the queue folder, the
    // queue module and the nested-run check, so no setting gets a run past a refusal
    await this.decide(specs, ctx, fields)
    if (this.closed) return null
    // the run goes on: it ends in onTestRunEnd (a run still going at the release is unfinished). A
    // run that entered while another was starting or open OVERLAPS it: neither gives file facts
    // (onTestRunStart, onTestRunEnd)
    this.runsOpen += 1
    return { slotted: await this.goOn(specs, ctx, fields, inherited, held.nestedCap) }
  }

  /** A counted run, past the policy: the queue's settings, and its admission. True when the
   *  admission held a slot for it. */
  private async goOn(specs: readonly TestSpecification[], ctx: SeamContext, fields: Fields, inherited: boolean, nestedCap: boolean): Promise<boolean> {
    const files = specs.length
    // a nested cap holds no slot, so no release undoes it: a run that holds no slot starts from
    // the projects' own worker counts
    if (this.held === null) this.uncap()
    // a nested run under the fast lane (or under a marker it does not know) gets its cap, before
    // the queue's settings are read: neither a throw from them nor a queue that is off skips it
    if (inherited && nestedCap) this.cap(specs)
    let cfg: QueueConfig
    try {
      cfg = queueConfig(this.opts.queue ?? {}, process.env)
    } catch (e) {
      this.unavailable(e)
      return false
    }
    if (!cfg.enabled) {
      this.sayOnce(`dvitest: admission bypassed (${cfg.offReason}) — running unqueued`)
      return false
    }
    if (inherited) {
      // an ancestor holds a slot for this run, or it is nested: take none, but be counted
      recordInherited(cfg.dir, cfg.budget, 'vitest', fields)
      return false
    }
    if (files === 0) {
      // nothing to run (`--changed` with nothing changed, `related` with nothing related): it
      // waits for nothing and takes no slot, but is counted
      recordNoFiles(cfg.dir, cfg.budget, 'vitest', fields, this.limits())
      return false
    }
    let q: QueueModule
    try {
      q = await this.deps.loadQueue()
    } catch (e) {
      this.unavailable(e)
      return false
    }
    this.queued = true
    try {
      return await this.admitOnce(q, cfg, specs, ctx, fields)
    } catch (e) {
      this.unavailable(e)
      return false
    }
  }

  /**
   * A run that would go to `target`: annotate and the policy, with the target in the context, before
   * anything is sent to it. Returns the row's fields, and the refusal when the policy refuses (the
   * caller skips that target; `refuseRemote` when every target was refused).
   */
  async askForRemote(specs: readonly TestSpecification[], target: string): Promise<{ fields: Fields; refuse?: string }> {
    const files = specs.length
    const ctx: SeamContext = { files, small: files >= 1 && files <= SMALL_MAX, inherited: false, target }
    const fields = await this.annotated(specs, ctx)
    const refuse = await this.judge(specs, ctx, fields)
    return refuse === null ? { fields } : { fields, refuse }
  }

  /** Every target the run could go to was refused: the run is refused, journaled ONCE, and thrown. */
  refuseRemote(message: string, fields: Fields): never {
    this.journalRefusal(message, fields, false)
    throw new Refusal(message)
  }

  /** A run that never runs here (neverLocal) and that no target takes: no slot is held, ONE
   *  refused row says why, and the start fails with the line. */
  async nowhere(line: string, routedBy: string, specs: readonly TestSpecification[]): Promise<never> {
    this.dropKept()
    // the row has what every refused row has: the annotate fields, and why the run stayed
    const files = specs.length
    const fields = await this.annotated(specs, { files, small: files >= 1 && files <= SMALL_MAX, inherited: false })
    if (this.stayedHere !== null) fields.stayedHere = this.stayedHere
    let cfg: QueueConfig | null = null
    try {
      cfg = queueConfig(this.opts.queue ?? {}, process.env)
    } catch {
      cfg = null
    }
    const limit = this.limits()
    if (cfg?.enabled === true) recordAdmit(cfg.dir, { budget: cfg.budget, kind: 'vitest', bypassed: false, refused: line, routedBy, fields, ...(limit === undefined ? {} : { limit }) })
    throw new Nowhere(line)
  }

  /** Did this start's run go to a target? */
  get wentRemote(): boolean {
    return this.remote !== null
  }

  /** What the route saw of its limited targets: every row of this start carries it (`dvitest`). */
  noteLimits(get: () => LimitFacts | undefined): void {
    this.limits = get
  }

  /** The run stays here because of what it would have sent: its row says why (names and rules,
   *  never a value). */
  keepHere(why: string): void {
    this.stayedHere = why
  }

  /** The route holds a slot for this run: the run's admission. */
  keepSlot(slot: Slot, waitedMs: number, since?: number): void {
    if (this.closed) return slot.release()
    this.dropKept()
    this.kept = { slot, waitedMs, ...(since !== undefined ? { since } : {}) }
  }

  /** The route waited for this run since `since`, and holds no slot for it. */
  waitedSince(since: number): void {
    this.since = since
  }

  /** Aborted when this start closes. */
  get closedSignal(): AbortSignal {
    return this.closing.signal
  }

  private dropKept(): void {
    const k = this.kept
    this.kept = null
    k?.slot.release()
  }

  /** The run went to a target, and this start merges its result. */
  markRemote(m: Omit<RemoteMark, 'written'>): void {
    this.remote = { ...m, written: false }
  }

  /**
   * The end of a remote run's merge. THE REDIRECT IS CHECKED: in a merge no globalSetup runs and no
   * worker starts; if either happened, vitest ran the run here (it ignored the redirect), and the
   * row and one line say so. A target that exited non-zero with a report that has no failure is RED.
   * The row is written later (writeRemote), when the exit status is final.
   */
  private endRemote(reason?: string, errors?: readonly unknown[], modules?: readonly unknown[]): void {
    const m = this.remote
    if (m === null || m.end !== undefined) return
    const redirectFailed = this.deps.globalSetupRan() || this.deps.tracker.started > this.startedBase
    // THE FILES only from the merge's own end, named from this machine's vitest root (the report's
    // paths were rewritten to it); on a redirectFailed row they are this machine's run
    const files = modules === undefined ? undefined : this.runFiles(m.specs, modules, errors ?? [])
    m.end = { ...(reason === undefined ? {} : { reason }), ...(errors === undefined ? {} : { errors }), ...(files === undefined ? {} : { files }), redirectFailed }
    if (redirectFailed) {
      this.deps.out(
        `dvitest: the remote result was not used — vitest ran this run here as well (no slot was taken here). The result above is this machine's. Please report it with your vitest version.`,
      )
    } else if (m.rc !== 0 && reason === 'passed') {
      process.exitCode = 1
      this.deps.out(`dvitest: target "${m.target}" exited with code ${m.rc}, but its report has no failure — the run is RED`)
    }
  }

  /** The remote run's ONE row, with how it ended: the merge's end (on a redirectFailed row, this
   *  machine's run), made `failed` by a target exit code that is not 0 with a passed report or by a
   *  final exit status that is not 0 (a coverage merge that threw after the end), `interrupted` by a
   *  signal's status (Ctrl-C); none when the merge never reached its end. */
  private writeRemote(code: number | undefined): void {
    const m = this.remote
    if (m === null || m.written) return
    m.written = true
    this.endRemote()
    const end = m.end!
    let result: Ended | null = null
    let files: FileFacts | undefined
    if (end.reason !== undefined && end.files !== undefined) {
      const fold = new HoldFiles()
      fold.add(end.files)
      files = fold.facts()
    }
    if (end.reason !== undefined) {
      result = this.endOf(end.reason, end.errors)
      const status = exitStatus(code ?? process.exitCode)
      // a signal's status (Ctrl-C: 130) is interrupted, as on a hold row; any other is failed
      if (result === 'passed') result = !end.redirectFailed && m.rc !== 0 ? 'failed' : status === 0 ? 'passed' : bySignal(status) ? 'interrupted' : 'failed'
    }
    if (m.cfg?.enabled === true) {
      recordAdmit(m.cfg.dir, { budget: m.cfg.budget, kind: 'vitest', bypassed: false, ...(m.routeWaitMs === undefined ? {} : { waitedMs: m.routeWaitMs }), remote: { target: m.target, resultMs: m.resultMs, redirectFailed: end.redirectFailed, ...(m.waitMs === undefined ? {} : { waitMs: m.waitMs }), ...(result === null ? {} : { result }), ...(m.runMs === undefined ? {} : { runMs: m.runMs }), ...files }, ...(m.routedBy === undefined ? {} : { routedBy: m.routedBy }), ...(m.limit === undefined ? {} : { limit: m.limit }), fields: m.fields })
    }
  }

  /** How one run ended: vitest's reason, made `failed` by an unhandled error (unless the config
   *  ignores them); null for a reason it does not know. */
  private endOf(reason: string | undefined, errors: readonly unknown[] | undefined): Ended | null {
    const r: Ended | null = reason === 'passed' || reason === 'failed' || reason === 'interrupted' ? reason : null
    const unhandled = (errors?.length ?? 0) > 0 && this.host.config.dangerouslyIgnoreUnhandledErrors !== true
    return unhandled ? worse(r, 'failed') : r
  }

  /** A watch run: capped, unqueued, journaled at its end, and never asked to the policy. */
  private async watchRun(specs: readonly TestSpecification[]): Promise<void> {
    // THE CAP ALWAYS APPLIES TO A WATCH RUN, before anything below can return
    this.cap(specs)
    const files = specs.length
    const inherited = heldState(process.env).inherited
    const fields = await this.annotated(specs, { files, small: files >= 1 && files <= SMALL_MAX, inherited })
    // WATCH MODE MAKES NO POLICY CALL, and its row says so
    fields.policy = 'skipped'
    if (this.closed) return
    let cfg: QueueConfig | null = null
    try {
      cfg = queueConfig(this.opts.queue ?? {}, process.env)
    } catch (e) {
      this.unavailable(e)
    }
    this.watchStarted(cfg, inherited, fields)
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

  /** Ask the policy (bounded). A refusal is journaled (ONE row, whenever the queue's settings can
   *  be read and its folder is usable) and thrown; anything else, a throw or no answer too, admits
   *  the run. */
  /** THE ONE POLICY CALL: bounded; an error is named in the row. Returns the refusal, or null. */
  private async judge(specs: readonly TestSpecification[], ctx: SeamContext, fields: Fields): Promise<string | null> {
    const { policy } = this.opts
    if (policy === undefined) return null
    let d: Decision | undefined
    try {
      d = await bounded(() => policy(specs, ctx), this.deps.seamMs)
    } catch (e) {
      fields.policyError = errorKind(e)
      if (e instanceof SeamTimeout) this.deps.out(`dvitest: the queue policy did not answer in ${this.deps.seamMs} ms — the run is admitted`)
    }
    return d !== undefined && d !== null && typeof d === 'object' && typeof d.refuse === 'string' ? d.refuse : null
  }

  /** A refusal's ONE row, whenever the settings can be read and the folder is usable: with no
   *  settings there is no folder to write the row to, and the refusal still stands. */
  private journalRefusal(message: string, fields: Fields, inherited: boolean): void {
    let cfg: QueueConfig | null = null
    try {
      cfg = queueConfig(this.opts.queue ?? {}, process.env)
    } catch {
      cfg = null
    }
    if (cfg?.enabled === true) recordRefused(cfg.dir, cfg.budget, 'vitest', message, fields, inherited, this.limits())
  }

  private async decide(specs: readonly TestSpecification[], ctx: SeamContext, fields: Fields): Promise<void> {
    const refuse = await this.judge(specs, ctx, fields)
    if (refuse === null) return
    this.journalRefusal(refuse, fields, ctx.inherited)
    throw new Refusal(refuse)
  }

  /** A watch run goes on unqueued; its row is written at its end, with how long it ran. */
  private watchStarted(cfg: QueueConfig | null, inherited: boolean, fields: Fields): void {
    this.sayOnce(WATCH_LINE)
    this.watchRuns.push({ at: Date.now(), cfg, inherited, fields })
  }

  /** Hold this start's one slot for this run: share a held normal slot, join the wait in flight,
   *  or start the wait. True when a slot is held for it; false when none will be (bypassed, closed). */
  private async admitOnce(q: QueueModule, cfg: QueueConfig, specs: readonly TestSpecification[], ctx: SeamContext, fields: Fields): Promise<boolean> {
    let waited = false
    for (;;) {
      if (this.closed) return false
      const held = this.held
      if (held !== null && (held.slot !== 'fast' || ctx.small)) {
        // share it; a small run on the fast lane gets the fast lane's worker cap
        if (held.slot === 'fast') this.cap(specs)
        return true
      }
      // nothing held, or only the fast lane and this run is not small: it waits for a normal slot
      let w = this.pending
      if (w === null) {
        if (waited) {
          // the wait ended with no slot (bypassed, the queue failed): the run goes on unqueued,
          // and a run that is not small keeps no fast-lane cap
          if (held !== null) this.uncap()
          return false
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
    const { kept, since } = this
    this.kept = null
    this.since = null
    const limit = this.limits()
    const a = await q.admit({
      ...(kept === null ? {} : { held: { slot: kept.slot, waitedMs: kept.waitedMs } }),
      ...(since === null ? {} : { since }),
      now: this.deps.now,
      dir: cfg.dir,
      budget: cfg.budget,
      heartbeatMs: cfg.heartbeatMs,
      maxWaitMs: cfg.maxWaitMs,
      pollMs: cfg.pollMs,
      ...(cfg.statusCommand === undefined ? {} : { statusCommand: cfg.statusCommand }),
      small: ctx.small,
      files: ctx.files,
      fields,
      ...(limit === undefined ? {} : { limit }),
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
    // THE RESULT IS PER HOLD: the runs that ended so far belong to the slot held until now (their
    // files too); the runs still open stay counted
    const ended = this.holdWorst
    this.holdWorst = null
    const endedFiles = this.holdFiles.facts()
    this.holdFiles = new HoldFiles()
    this.held = a
    if (a.slot !== 'fast') this.uncap()
    // the workers, and any run they start, see that a slot is held for them, and which kind
    holders().add(this)
    setMarker()
    // a run that is not small has its normal slot: the fast lane goes back now, with the runs that
    // ended under it (a run still going goes on under the normal slot)
    if (fast !== null) fast.release(holdEnd(ended, endedFiles))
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

  /** A run's end: vitest's reason, its unhandled errors and its test modules (`modules` undefined:
   *  not given, so its files are unknown). */
  async onTestRunEnd(reason?: string, errors?: readonly unknown[], modules?: readonly unknown[]): Promise<void> {
    if (this.remote !== null) return this.endRemote(reason, errors, modules)
    const r = this.watchRuns.shift()
    if (r === undefined) {
      // run mode: the slot goes back at close, after the teardown and the workers; the run's end
      // is counted, and folded into the hold's result
      if (this.host.config.watch === true) return
      const overlapped = this.overlap
      this.runsOpen = Math.max(0, this.runsOpen - 1)
      this.clearOverlap()
      this.holdWorst = worse(this.holdWorst, this.endOf(reason, errors))
      // OVERLAP MEANS UNKNOWN: an end of overlapping runs (only the API or the UI makes them) cannot
      // be paired with its start, so the hold's files are unknown and its errors name nothing; a
      // run that held no slot (bypassed, unqueued) gives its files to no hold
      const start = this.runStarts.shift()
      if (overlapped || start === undefined) this.holdFiles.add({ files: null, errorNames: [], errorMore: 0 })
      else if (start.slotted) this.holdFiles.add(this.runFiles(start.specs, modules, errors ?? []))
      return
    }
    const end = Date.now()
    // a run that started while another ran waited for that one's end: time it from there
    const from = Math.max(r.at, this.lastWatchEnd)
    this.lastWatchEnd = end
    if (r.cfg?.enabled === true) recordWatch(r.cfg.dir, r.cfg.budget, r.inherited ? 'vitest:inherited' : 'vitest', r.at, end - from, r.fields)
  }

  /** One run's files from its end (run-files.ts); unknown under a config whose modules can be
   *  placeholders (preParse, browser mode), its errors as usual. */
  private runFiles(specs: readonly TestSpecification[] | undefined, modules: readonly unknown[] | undefined, errors: readonly unknown[]): RunFiles {
    const run = runFilesOf(this.host.config.root, specs, modules, errors)
    return placeholderModules(this.host.config, this.host.projects, specs) ? { ...run, files: null } : run
  }

  /**
   * The end of this start: the wait in flight is aborted, and the slot given back at once. THE ROWS
   * WAIT FOR THE FINAL EXIT STATUS: vitest sets it after its onClose hooks (a globalSetup teardown
   * that throws) or after the merge's end (a coverage merge that throws), so the hold row and the
   * remote row are written when `settled` resolves (vitest has closed), or at once when the exit hook
   * closes with `code`, or when there is nothing to wait for. A second close (the exit hook after
   * onClose) writes what still waits, with its code, and does nothing else.
   */
  close(code?: number, settled?: PromiseLike<unknown>): void {
    if (this.closed) return this.settle(code)
    // a merge that never reached its end (it threw) still writes its row
    this.endRemote()
    this.closed = true
    this.closing.abort()
    this.pending?.ctl.abort()
    this.dropKept()
    const hold = this.release()
    this.unwritten = (c) => {
      this.unwritten = null
      hold?.(c)
      this.writeRemote(c)
    }
    // ON A TARGET: the run ended there once its slot is back (the sending side times it)
    this.deps.sayEnded()
    if (code !== undefined || typeof settled?.then !== 'function') return this.settle(code)
    settled.then(
      () => this.settle(undefined),
      () => this.settle(undefined),
    )
  }

  /** The rows that still wait (close), written with the exit status `code` (else process.exitCode). */
  private unwritten: ((code: number | undefined) => void) | null = null
  private settle(code: number | undefined): void {
    this.unwritten?.(code)
  }

  /** The hold's result at its last release: its runs' worst, a run still going, the exit status. */
  private lastResult(code: number | undefined): Ended | null {
    let r = this.holdWorst
    if (this.runsOpen > 0) r = worse(r, 'interrupted')
    const status = exitStatus(code ?? process.exitCode)
    if (status !== 0) {
      if (bySignal(status)) r = worse(r, 'interrupted')
      // vitest sets 1 for an interrupted run (--bail): that 1 does not make the run a failure
      else if (!(status === 1 && this.holdWorst === 'interrupted')) r = worse(r, 'failed')
    }
    return r
  }

  /** Gives the slot back now; returns the hold row's writer, which takes the final exit status. */
  private release(): ((code: number | undefined) => void) | null {
    const held = this.held
    if (held === null) return null
    this.held = null
    this.uncap()
    holders().delete(this)
    // the marker goes with the last holder of this process, and follows what the others hold
    setMarker()
    const write = held.releaseSlot()
    // THE FILES ARE FIXED AT THE UNLOCK: a run still open now leaves them unknown, even if its end
    // comes before the row is written
    const files = this.runsOpen > 0 ? undefined : this.holdFiles.facts()
    return (code) => write(holdEnd(this.lastResult(code), files))
  }
}

interface VitestLike extends RunHost {
  config: { watch: boolean; reporters: unknown[] }
  onClose: (fn: () => void) => void
  /** Inside an onClose hook: the close in progress (vitest caches it), which ends once the exit
   *  status of the teardown is set. */
  close: () => Promise<void>
}

/** What the plugin added to one vitest instance: the config of the start it hooked, and its run. */
interface Hooked {
  config: object
  run: QueueRun
  /** This start's route, while it runs (vitest runs the projects' hooks together): a later hook
   *  waits for it before it reads whether the run went to a target. */
  route?: Promise<void>
}

const STARTED = Symbol.for('dvitest.startedSaid')
const FAILED = Symbol.for('dvitest.failedSaid')
const ENDED = Symbol.for('dvitest.endedSaid')

/** In the target role, say once that a test failed (`dvitest: failed <run>`): a slot run the lease
 *  bound stops after it is RED, not run again (remote/run.ts). The run can only make itself RED this
 *  way, so the line needs no proof. */
export function sayFailed(state: string, env: NodeJS.ProcessEnv = process.env, write: (line: string) => void = (l) => process.stderr.write(l), g: Record<symbol, unknown> = globalThis as never): void {
  if (state !== 'failed' || env.DVITEST_ROLE !== 'target' || !env.DVITEST_RUN || g[FAILED] === true) return
  g[FAILED] = true
  write(`dvitest: failed ${env.DVITEST_RUN}\n`)
}

/** The target role's reporter hooks that say a failure (sayFailed): a failed test case, and a failed
 *  module or suite (an import error, a beforeAll that throws), which no test case reports. */
export function targetSayers(env: NodeJS.ProcessEnv = process.env, write?: (line: string) => void, g?: Record<symbol, unknown>) {
  const say = (state: string) => sayFailed(state, env, write, g)
  return {
    onTestCaseResult: (tc: { result: () => { state: string } }) => say(tc.result().state),
    onTestModuleEnd: (m: { state: () => string }) => say(m.state()),
    onTestSuiteResult: (s: { state: () => string }) => say(s.state()),
  }
}

/** In the target role, say once that the run ended, after its slot was given back (QueueRun.close):
 *  only after `started` was said. Display only: the sending side times the run with it (remote/run.ts). */
export function sayEnded(env: NodeJS.ProcessEnv = process.env, write: (line: string) => void = (l) => process.stderr.write(l), g: Record<symbol, unknown> = globalThis as never): void {
  if (env.DVITEST_ROLE !== 'target' || !env.DVITEST_RUN || g[STARTED] !== true || g[ENDED] === true) return
  g[ENDED] = true
  write(`dvitest: ended ${env.DVITEST_RUN}\n`)
}

/** In the target role, say once that the run started (after its admission). */
function sayStarted(): void {
  const g = globalThis as unknown as Globals
  if (process.env.DVITEST_ROLE !== 'target' || !process.env.DVITEST_RUN || g[STARTED] === true) return
  g[STARTED] = true
  process.stderr.write(`dvitest: started ${process.env.DVITEST_RUN}\n`)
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
export function queuePlugin(opts: QueuePluginOptions = {}): { name: string; configureVitest: (ctx: { vitest: any }) => void | Promise<void> } {
  // a remote option that cannot work fails the config load, naming the name, never a value
  checkRemoteOptions(opts)
  return {
    name: 'dvitest:queue',
    async configureVitest({ vitest }: { vitest: VitestLike }) {
      const g = globalThis as unknown as Globals
      g[HOOKED] ??= new WeakMap<object, Hooked>()
      const hooked = g[HOOKED] as WeakMap<object, Hooked>
      const prior = hooked.get(vitest)
      if (prior?.config === vitest.config) {
        // NEVERLOCAL IN ONLY SOME PROJECT CONFIGS: a dvitest() without it took this start first
        await neverUnread(vitest as never, opts, prior, NEVER_SOME)
        // TARGETS IN ONLY SOME PROJECT CONFIGS: a dvitest() with no targets took this start first,
        // so these targets cannot send it; a run that would have gone says so (once per start)
        if ((opts.targets?.length ?? 0) > 0 && !asked().has(vitest.config)) {
          asked().add(vitest.config)
          if (await wouldGo(vitest as never, opts)) {
            process.stderr.write(
              "dvitest: this run stays here — the targets are set in only some project configs, and a dvitest() with no targets took the run first. Put the same dvitest({ targets }) in each project's config, or use `extends: true`.\n",
            )
          }
        }
        return
      }
      // a restart (a config edit) happens only in watch mode, which admits nothing, so the
      // globalSetup mark of the earlier start is never read again
      if (prior !== undefined) prior.run.close()
      const run = new QueueRun(vitest, opts)
      const entry: Hooked = { config: vitest.config, run }
      hooked.set(vitest, entry)
      vitest.config.reporters.push({
        onTestRunStart: async (specs: readonly TestSpecification[]) => {
          await run.onTestRunStart(specs)
          // ON A TARGET: the run was admitted in this machine's queue, so it has STARTED. The
          // sending side reads this line: before it, a failure may move the run; after it, never.
          sayStarted()
        },
        // the run's test modules too: its row names each file and vitest's state for it (run-files.ts)
        onTestRunEnd: (modules: unknown, errors: unknown, reason?: string) => run.onTestRunEnd(reason, Array.isArray(errors) ? errors : [], Array.isArray(modules) ? modules : undefined),
        ...targetSayers(),
      })
      if (prior === undefined) {
        // ON A TARGET: THE MODULE NET (remote/modules.ts), from this main process, when vitest
        // closes: after the global teardown, which may import a module too (vitest runs the onClose
        // hooks after it). A list that cannot be written is missing, and a result without it is RED
        const modules = process.env.DVITEST_ROLE === 'target' ? process.env.DVITEST_MODULES : undefined
        if (modules) {
          vitest.onClose(() => {
            try {
              writeModules(vitest as never, modules)
            } catch {
              // see above
            }
          })
        }
        // the onClose hooks run only inside vitest.close(), so close() here answers that same close
        vitest.onClose(() => hooked.get(vitest)?.run.close(undefined, vitest.close()))
        process.once('exit', (code) => hooked.get(vitest)?.run.close(code))
      }
      if (opts.neverLocal !== undefined) neverAsked().add(vitest.config)
      if ((opts.targets?.length ?? 0) > 0) {
        asked().add(vitest.config)
        entry.route = routeStart(vitest as never, opts, run)
        await entry.route
      } else if (opts.neverLocal !== undefined) {
        // NO TARGET, and a run that may never run here: the route asks neverLocal, and fails the
        // start when it gives a reason (remote/route.ts)
        entry.route = routeStart(vitest as never, opts, run)
        await entry.route
      }
    },
  }
}

/** The starts (by `vitest.config`) whose route a dvitest plugin with targets was asked for. */
const ASKED = Symbol.for('dvitest.routeAsked')
function asked(): WeakSet<object> {
  const g = globalThis as unknown as Globals
  g[ASKED] ??= new WeakSet<object>()
  return g[ASKED] as WeakSet<object>
}

/** The starts (by `vitest.config`) whose route a dvitest plugin with neverLocal asked. */
const NEVER_ASKED = Symbol.for('dvitest.neverAsked')
function neverAsked(): WeakSet<object> {
  const g = globalThis as unknown as Globals
  g[NEVER_ASKED] ??= new WeakSet<object>()
  return g[NEVER_ASKED] as WeakSet<object>
}

const NEVER_SOME = "neverLocal is set in only some project configs, and a dvitest() without it took the run first. Put the same dvitest({ neverLocal }) in each project's config, or use `extends: true`"
const NEVER_ROOT = "neverLocal is set in the root config, and vitest calls a root plugin for a project only when the project extends the root config. Put dvitest({ neverLocal }) in each project's config, or use `extends: true`"

/** The run's test specs, as the route globs them (once). */
function specsOf(vitest: { config: object } & Record<string, any>, filters: string[]): () => Promise<TestSpecification[]> {
  let specs: TestSpecification[] | null = null
  return async () => {
    if (specs === null) {
      specs = (await vitest.globTestSpecifications(filters)) as TestSpecification[]
      vitest.clearSpecificationsCache?.()
    }
    return specs
  }
}

/** NEVERLOCAL NO HOOK ASKED (a project-based run): a start whose route no dvitest() with neverLocal
 *  asked, and whose run did not go to a target, FAILS with the never-runs-here line when this
 *  neverLocal gives a reason (as the route itself would: remote/route.ts). The same rules: not for a
 *  run that always runs here, nor under DVITEST_LOCAL=1, nor for a run of no test file. */
async function neverUnread(vitest: { config: object } & Record<string, any>, opts: RemoteOptions, first: Hooked | undefined, why: string): Promise<void> {
  if (opts.neverLocal === undefined || neverAsked().has(vitest.config)) return
  neverAsked().add(vitest.config)
  // THE FIRST HOOK'S ROUTE ENDS FIRST: it may be sending the run right now (vitest runs the
  // projects' hooks together). A route that failed has failed the start already
  if (first?.route !== undefined && !(await first.route.then(() => true, () => false))) return
  if (first?.run.wentRemote === true) return
  const { chooseRoute, nowhereLine } = await import('./remote/route.js')
  const { cliFilters, runShape } = await import('./remote/start.js')
  const own: unknown = (vitest.config as Record<string, unknown>)._cliFilters
  const filters = cliFilters(process.argv) ?? (Array.isArray(own) ? (own as string[]) : [])
  const specs = specsOf(vitest, filters)
  const choice = await chooseRoute({ ...opts, targets: [], route: 'auto' }, runShape(vitest as never), { env: process.env, localTraits: [process.platform, process.arch], localSlotFree: async () => false, isParked: () => false, files: async () => (await specs()).map((x) => x.moduleId) })
  if (choice.kind === 'local' && choice.note !== undefined) process.stderr.write(`${choice.note}\n`)
  if (choice.kind !== 'local' || choice.never === undefined) return
  const line = nowhereLine(choice.never, why)
  // through the start's own run: one refused row, and no slot held (a slot its route kept goes back)
  if (first !== undefined) await first.run.nowhere(line, `neverLocal: ${choice.never}`, await specs())
  throw new Nowhere(line)
}

/** Would this start have asked for a target with these targets (anything but a quiet local route)?
 *  A DVITEST_TARGET no target has counts: the run would have failed there. */
async function wouldGo(vitest: { config: object } & Record<string, any>, opts: RemoteOptions): Promise<boolean> {
  try {
    const { chooseRoute } = await import('./remote/route.js')
    const { cliFilters, runShape } = await import('./remote/start.js')
    // THE RUN'S FILES, as the route counts them: a run no target takes would not have gone
    const own: unknown = (vitest.config as Record<string, unknown>)._cliFilters
    const internal = Array.isArray(own) ? (own as string[]) : []
    const filters = cliFilters(process.argv) ?? internal
    let ids: string[] | null = null
    const files = async () => {
      if (ids === null) {
        const specs: { moduleId: string }[] = await vitest.globTestSpecifications(filters)
        vitest.clearSpecificationsCache?.()
        ids = specs.map((s) => s.moduleId)
      }
      return ids
    }
    const choice = await chooseRoute(opts, runShape(vitest as never), { env: process.env, localTraits: [process.platform, process.arch], localSlotFree: async () => false, isParked: () => false, files })
    return !(choice.kind === 'local' && choice.quiet)
  } catch {
    return true
  }
}

/** TARGETS NO HOOK READ: a plugin with targets in the ROOT config of a project-based run is asked
 *  for no route (vitest 5.1 calls `configureVitest` only for each project's plugins, and a project
 *  that does not extend the root config does not get the root's plugins; a project's own dvitest()
 *  with no targets wins the start). Called when the run starts (a root reporter's onInit, plugin
 *  configureServer): too late to send the run, so a run that would have gone says in one line that
 *  it stays here, and how to fix it. */
export async function rootTargetsUnread(vitest: { config: object } & Record<string, any>, opts: RemoteOptions): Promise<void> {
  const g = globalThis as unknown as Globals
  await neverUnread(vitest, opts, (g[HOOKED] as WeakMap<object, Hooked> | undefined)?.get(vitest), NEVER_ROOT)
  if ((opts.targets?.length ?? 0) === 0) return
  if (asked().has(vitest.config)) return
  if (!(await wouldGo(vitest, opts))) return
  process.stderr.write(
    "dvitest: this run stays here — the targets are set in the root config, and vitest calls a root plugin for a project only when the project extends the root config. Put dvitest({ targets }) in each project's config, or use `extends: true`.\n",
  )
}
