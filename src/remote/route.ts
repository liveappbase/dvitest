// Where a run goes. Decided once per start of vitest, before anything is sent.
//
// LOCAL, NO QUESTION ASKED: the target role (this IS a remote run) and nested runs; DVITEST_LOCAL=1;
// route "local" or no targets; watch mode, --ui, a snapshot update, coverage, --merge-reports,
// --standalone, browser mode, a blob reporter given here, and any command that is not a run
// (`vitest list`, `vitest bench`, ...). Each of these either needs this machine (a watcher, a
// browser, files written back) or would lose its meaning on a merge. A selection made from this
// checkout's state (`--changed`, `--last-failed`, `vitest related`) is an item of the supported
// shape (shape.ts), checked with the others at the start of a remote run.
//
// MANUAL (the default): the target DVITEST_TARGET names, if it has the run's traits; with no
// DVITEST_TARGET the run is local and says nothing. A DVITEST_TARGET no target has fails the run,
// unless the project opted in to a machine file that is broken: then it stays here, quietly (the
// file's own line says why). AUTO: only when every local slot is held, the
// healthy targets with the run's traits, in order; a run that needs a trait this machine lacks
// goes away whatever the queue. Auto is off until a project turns it on. A run that fits a target
// but finds none healthy waits in start.ts, with the targets it fits (`fit`).
//
// PREFERFILES (a target key, auto only): a run of at least `preferFiles` files that fits the target
// goes to it BEFORE the local-slot check, when the target is not parked and this machine has no run
// in flight on it (an in-flight list that cannot be read counts as one). The first such target wins.
//
// NEVERLOCAL (a project option): a reason means the run never runs here. It is asked once the run
// may leave (after the shapes that need this machine), on the manual and the auto route; the route
// then skips the local-slot stay, and a run no target takes comes back local with `never` set: the
// start fails it (start.ts), and holds no slot. A throw fails the start.
//
// THE TARGETS IN ORDER: the route walks the targets the run would go to now, and the first that
// takes it ends the walk (a later target is asked nothing; remoteRun asks it only when the ones
// before it fail before the start). Each target's POLICY (`refuse`, once per selection) comes before
// anything is asked of the target: a refused one is LEFT OUT (neither free nor busy: no state read,
// never in the wait); a slot target the policy permits is then asked its state. A target with no
// slot is asked alone; slot targets next to each other are asked together, so several silent
// brokers cost one answerMs. When every target is refused, the run is REFUSED (`kind: 'refused'`),
// as remoteRun refuses it.
//
// A SLOT TARGET (Target.slot: a CI runner host that shares its slot pool with CI, slot.ts) is asked
// for its broker's state (`admit`) only when the run would go to it now: a busy one is left out for
// this run as a parked one is (the pool, preferFiles, the wait, the manual route). THE WHOLE-SUITE
// ESTIMATE: a neverLocal answer with `cpuSeconds` leaves out each slot target whose estimate
// (cpuSeconds / its cpus + its setup) is over neverLocalMaxMin; with none left the run is told to run
// in CI. With no cpuSeconds there is no bound, and one line says so.
//
// A LIMITED TARGET (`maxInFlight` in limits.json, machine targets only: remote/machine.ts) is asked a
// HINT on the auto route (`full`, start.ts: the live tickets of this machine for it, counted as the
// send counts them): at the limit it is busy for this run as a busy slot target is (left out of the
// walk, the preferFiles walk, the fallback list and the wait's rounds). A slot target with a limit
// needs both. A hint can be stale: the send decides (run.ts). The manual route never asks it.
import { isLimit } from '../queue/record.js'
import { DEFAULT_SETUP_S, estimateMin, NEVER_LOCAL_MAX_MIN } from './slot.js'
import type { RemoteOptions, Target } from './types.js'

/** What vitest's resolved config says about this start. */
export interface RunShape {
  watch: boolean
  ui: boolean
  update: boolean
  coverage: boolean
  mergeReports: boolean
  standalone: boolean
  browser: boolean
  /** Typecheck mode. */
  typecheck?: boolean
  blobReporter: boolean
  /** A file selection made from THIS checkout's state (`--changed`, `--last-failed`):
   *  the target has neither the uncommitted changes (its tree is clean at the snapshot) nor this
   *  machine's results cache, so it would pick other files. Its flag, or null. */
  selection?: string | null
  /** The vitest command word (`run`, `list`, ...), `run` for a bare `vitest` with no TTY, null
   *  when vitest was not started from its command line. */
  command: string | null
}

/** A local choice's `stay` is the journal's reason (`stayedHere`) for a run that could have gone;
 *  on a stay for no healthy target, `fit` is the targets that take the run once one is unparked,
 *  and `fitsHere` whether this machine has every trait it needs. */
export type RouteChoice =
  /** `note`: the one line of a run that runs here although neverLocal had a say (DVITEST_LOCAL=1). */
  | { kind: 'local'; reason: string; quiet: boolean; stay?: string; fit?: Target[]; fitsHere?: boolean; never?: string; note?: string }
  /** `never`: neverLocal's reason (the run must not fall back here); `routedBy`: the journal's
   *  reason when preferFiles or neverLocal sent the run. */
  | { kind: 'remote'; targets: Target[]; never?: string; routedBy?: string }
  /** Every target the run would go to now is refused by the policy: `target` is the last one asked. */
  | { kind: 'refused'; target: string; reason: string }

/** What a REMOTE choice of the auto route would wait for when every target it was sent to is full
 *  at the send (start.ts waits again): the targets it fits, and whether it may run here. A side table,
 *  so the choice's own shape stays as it is. */
export const WAIT_ON = new WeakMap<RouteChoice, { fit: Target[]; fitsHere: boolean }>()

/** The one line of a start that never runs here and that no target takes. */
export const nowhereLine = (reason: string, why: string): string => `dvitest: this run never runs here (${reason}), and no target takes it (${why})`

export interface RouteDeps {
  env: Record<string, string | undefined>
  /** This machine's traits: its platform and its CPU type (process.platform, process.arch). */
  localTraits: string[]
  /** Is a local slot free right now? Asked only on the auto route. */
  localSlotFree: () => Promise<boolean>
  isParked: (name: string) => boolean
  /** Claim the target for a preferFiles run: true when this machine has no run in flight there and
   *  this run now holds the claim (start.ts holds it through the attempt); false when it is busy or
   *  cannot tell. Asked in order, only for a target the run qualifies for; absent: never claimed. */
  claim?: (name: string) => boolean
  /** The run's test files (absolute module ids), one per spec, as vitest globs them from the
   *  command line's filters. Asked only when a rule reads them (maxFiles, preferFiles, traitsFor,
   *  localOnly, neverLocal). */
  files?: () => Promise<readonly string[]>
  /** A target with a `slot`: why it is busy for this run (its broker's state), or null. Asked only
   *  for a target the run would go to now; absent: never busy. */
  admit?: (t: Target) => Promise<string | null>
  /** THE POLICY for a target, asked before anything is asked of the target (its state): its refusal,
   *  or null. Asked in order, only until a target takes the run (slot targets next to each other
   *  are asked together, so the rest of the taker's group is asked too); absent: none refuses. */
  refuse?: (t: Target) => Promise<string | null>
  /** A limited target on the auto route: why it is full for this run (the in-flight hint), or null.
   *  Absent: never full. */
  full?: (t: Target) => string | null
  /** A target's setup in seconds (the p50 of its journal's targetWaitS), or null (then 120 s). */
  setupS?: (name: string) => number | null
  /** One line for the person (a run that never runs here and has no time bound). */
  say?: (line: string) => void
}

/** neverLocal's answer: its reason, and the run's cpu seconds when it gave them. */
interface Never {
  reason: string
  cpuSeconds?: number
}

/** Set by the machine-file merge (machine.ts) on the options of a project that opted in and whose
 *  machine file is broken: a DVITEST_TARGET no target has may be one of the file's, so the run
 *  stays here (the file's own line said why) instead of failing. A global symbol: another copy of
 *  dvitest reads it. */
export const MACHINE_FILE_BROKEN = Symbol.for('dvitest.machineFileBroken')
/** Set with it: the machine file's own line (why it is not used), for a run that never runs here. */
export const MACHINE_FILE_PROBLEM = Symbol.for('dvitest.machineFileProblem')

/** Set by the machine-file merge on the options of a project that opted in: the limits of the
 *  machine targets (`maxInFlight`, by target name; limits.json). A global symbol: another copy of
 *  dvitest reads it. */
export const MACHINE_LIMITS = Symbol.for('dvitest.machineLimits')

/** The limit of target `name` (an integer from 1 to 1000), or undefined when it has none. */
export function limitOf(o: RemoteOptions, name: string): number | undefined {
  const m = (o as Record<symbol, unknown>)[MACHINE_LIMITS]
  if (m === null || typeof m !== 'object' || !Object.hasOwn(m, name)) return undefined
  const n = (m as Record<string, unknown>)[name]
  return isLimit(n) ? n : undefined
}

const local = (reason: string, quiet = true, stay?: string): RouteChoice => (stay === undefined ? { kind: 'local', reason, quiet } : { kind: 'local', reason, quiet, stay })

/** THE ONE CHECK OF A DVITEST_TARGET that names no configured target: the error, or null (it names
 *  one, it is unset, the run is on a target or nested, or the machine file is not used). The start
 *  asks it on the configured list before it leaves a target out, so a typo never passes as a target
 *  that was left out. */
export function namedTargetError(o: RemoteOptions, env: Record<string, string | undefined>): string | null {
  if (env.DVITEST_ROLE === 'target' || env.DVITEST_CHILD === '1' || (env.DVITEST_QUEUE_HELD !== undefined && env.DVITEST_QUEUE_HELD !== '')) return null
  const named = env.DVITEST_TARGET ?? ''
  const targets = o.targets ?? []
  if (named === '' || targets.length === 0 || targets.some((t) => t.name === named)) return null
  if ((o as Record<symbol, unknown>)[MACHINE_FILE_BROKEN] === true) return null
  return `dvitest: DVITEST_TARGET names "${named}", but the targets are: ${targets.map((t) => t.name).join(', ')}`
}

/** Whether the route of this run can send it anywhere: the auto route, with targets, and none of
 *  chooseRoute's early stays (a run on a target, a nested run, DVITEST_LOCAL=1, a shape that must
 *  run here). A run that cannot
 *  send leaves no target out and notes no limit. */
export function routeCanSend(o: RemoteOptions, env: Record<string, string | undefined>, shape: RunShape): boolean {
  if (env.DVITEST_ROLE === 'target' || env.DVITEST_CHILD === '1' || (env.DVITEST_QUEUE_HELD !== undefined && env.DVITEST_QUEUE_HELD !== '')) return false
  if (env.DVITEST_LOCAL === '1') return false
  // a run whose shape keeps it here (watch mode, coverage, ...): chooseRoute's stay
  if (needsHere(shape) !== undefined) return false
  return (o.route ?? 'manual') === 'auto' && (o.targets ?? []).length > 0
}

export async function chooseRoute(o: RemoteOptions, shape: RunShape, deps: RouteDeps): Promise<RouteChoice> {
  const env = deps.env
  if (env.DVITEST_ROLE === 'target') return local('this run is on a target')
  if (env.DVITEST_CHILD === '1' || (env.DVITEST_QUEUE_HELD !== undefined && env.DVITEST_QUEUE_HELD !== '')) return local('a nested run')
  // THE RUN'S OWN FILES, globbed once, only when a rule reads them
  let globbed: readonly string[] | null = null
  const runFiles = async () => (globbed ??= deps.files === undefined ? [] : await deps.files())
  // a run that cannot work as a merge, or needs this machine: neverLocal is never asked for it
  const stay = needsHere(shape)
  if (env.DVITEST_LOCAL === '1') {
    // A PERSON'S ESCAPE: the run runs here, and says so when neverLocal would have kept it off, or
    // failed (a throw does not fail a run a person sent here)
    let note: string | null = null
    try {
      const despite = stay === undefined ? await neverHere(o, runFiles) : null
      if (despite !== null) note = `dvitest: this run runs here despite neverLocal (${despite.reason}), because DVITEST_LOCAL=1`
    } catch (e) {
      note = `dvitest: this run runs here because DVITEST_LOCAL=1, and ${(e as Error).message.replace(/^dvitest: /, '')}`
    }
    return note === null ? local('DVITEST_LOCAL=1') : { kind: 'local', reason: 'DVITEST_LOCAL=1', quiet: true, note }
  }
  const targets = o.targets ?? []
  const route = o.route ?? 'manual'
  if (route === 'local' || targets.length === 0) {
    // NO TARGET: a run that never runs here has nowhere to go
    const never = stay === undefined ? (await neverHere(o, runFiles))?.reason ?? null : null
    if (never === null) return local('no remote route')
    const problem = (o as Record<symbol, unknown>)[MACHINE_FILE_PROBLEM]
    const why = route === 'local' ? "no targets: the route is 'local'" : typeof problem === 'string' ? `no targets: ${problem}` : 'no targets'
    return { kind: 'local', reason: why, quiet: false, never }
  }
  const named = env.DVITEST_TARGET ?? ''
  if (named !== '' && !targets.some((t) => t.name === named)) {
    if ((o as Record<symbol, unknown>)[MACHINE_FILE_BROKEN] === true) return local(`DVITEST_TARGET names "${named}", and the machine file is not used`)
    throw new Error(namedTargetError(o, env) ?? `dvitest: DVITEST_TARGET names "${named}"`)
  }
  if (stay !== undefined) return local(`${stay} runs here`, named === '')
  const nv = await neverHere(o, runFiles)
  const never = nv?.reason ?? null
  const c = await fitted(o, deps, targets, route, named, nv, runFiles)
  if (never === null || c.kind === 'refused') return c
  if (c.kind === 'remote') {
    const r: RouteChoice = { ...c, never, routedBy: c.routedBy ?? `neverLocal: ${never}` }
    const w = WAIT_ON.get(c)
    if (w !== undefined) WAIT_ON.set(r, { fit: w.fit, fitsHere: false })
    return r
  }
  return { ...c, quiet: false, never, ...(c.stay === 'no healthy target' ? { fitsHere: false } : {}) }
}

/** Why a run of this shape runs here whatever the route (it cannot work as a merge, or needs this
 *  machine), or undefined. */
function needsHere(shape: RunShape): string | undefined {
  const why: [boolean, string][] = [
    [shape.watch, 'watch mode'],
    [shape.ui, '--ui'],
    [shape.update, 'a snapshot update'],
    [shape.coverage, 'coverage'],
    [shape.mergeReports, '--merge-reports'],
    [shape.standalone, '--standalone'],
    [shape.browser, 'browser mode'],
    [shape.typecheck === true, 'typecheck mode'],
    [shape.blobReporter, 'a blob reporter'],
    [shape.command === null, 'vitest was not started from its command line'],
    // `vitest related` is a run whose files come from this checkout: the supported shape says so
    [shape.command !== null && shape.command !== 'run' && shape.command !== 'related', `\`vitest ${shape.command ?? ''}\` is not a run`],
  ]
  return why.find(([c]) => c)?.[1]
}

/** neverLocal's reason, or null. A throw fails the start; a value that is not a reason or nothing
 *  counts as a reason (the run then never runs here). A run of no test file is not asked: it runs
 *  nothing, so it is not a run that could leave. */
async function neverHere(o: RemoteOptions, runFiles: () => Promise<readonly string[]>): Promise<Never | null> {
  if (o.neverLocal === undefined) return null
  const files = [...new Set(await runFiles())]
  if (files.length === 0) return null
  let r: unknown
  try {
    r = await o.neverLocal(files)
  } catch (e) {
    throw new Error(`dvitest: neverLocal failed (${e instanceof Error ? e.message.split('\n')[0] : String(e)})`)
  }
  if (r === undefined || r === null || r === '') return null
  if (typeof r === 'string') return { reason: r }
  // THE ESTIMATE'S FORM: { reason, cpuSeconds }; a cpuSeconds that is not a count of seconds is none
  if (typeof r === 'object' && typeof (r as Never).reason === 'string') {
    const { reason, cpuSeconds } = r as Never
    if (reason === '') return null
    return typeof cpuSeconds === 'number' && Number.isFinite(cpuSeconds) && cpuSeconds >= 0 ? { reason, cpuSeconds } : { reason }
  }
  return { reason: 'neverLocal did not return a reason or nothing' }
}

/** The route of a run that may leave: fitted to the targets, then the queue. With `never` set the
 *  run has no local-slot stay. */
async function fitted(o: RemoteOptions, deps: RouteDeps, targets: Target[], route: string, named: string, nv: Never | null, runFiles: () => Promise<readonly string[]>): Promise<RouteChoice> {
  const never = nv?.reason ?? null
  // THE RUN'S OWN FILES: its size, its traits, and whether it may leave at all
  const unique = async () => [...new Set(await runFiles())]
  const sized = (t: Target, n: number) => t.maxFiles === undefined || (n >= 1 && n <= t.maxFiles)
  // THE TRAITS THE RUN NEEDS, asked only once paused and size leave a target that may take it: a
  // run no target takes never runs traitsFor (it stays here quietly, whatever traitsFor would say)
  let need = [...(o.requires?.traits ?? [])]
  const needs = async (): Promise<RouteChoice | null> => {
    if (o.traitsFor === undefined) return null
    try {
      const more = await o.traitsFor(await unique())
      if (!Array.isArray(more) || more.some((x) => typeof x !== 'string')) throw new TypeError('it did not return a list of traits')
      need = [...new Set([...need, ...more])]
      return null
    } catch (e) {
      const why = `traitsFor failed (${e instanceof Error ? e.message.split('\n')[0] : String(e)})`
      return local(why, false, `traits: ${why}`)
    }
  }
  const keepHere = async (): Promise<string | null> => {
    if (o.localOnly === undefined) return null
    try {
      const r = await o.localOnly(await unique())
      if (r === undefined || r === null || r === '') return null
      return typeof r === 'string' ? r : 'localOnly did not return a reason or nothing'
    } catch (e) {
      return `localOnly failed (${e instanceof Error ? e.message.split('\n')[0] : String(e)})`
    }
  }
  const lacks = (t: Target) => need.filter((x) => !(t.traits ?? []).includes(x))
  // THE POLICY, once per target, before anything is asked of it: a refused target is left out
  // (neither free nor busy)
  const refused = new Map<string, string>()
  const policyOf = new Map<string, Promise<string | null>>()
  const refusedWhy = async (t: Target): Promise<string | null> => {
    if (deps.refuse === undefined) return null
    let p = policyOf.get(t.name)
    if (p === undefined) policyOf.set(t.name, (p = deps.refuse(t)))
    const why = await p
    if (why !== null) refused.set(t.name, why)
    return why
  }
  // A SLOT TARGET'S STATE, once per target: why it is busy, or null
  const busy = new Map<string, string>()
  // the targets busy only because they are at their limit: a limit is no slot
  const atLimit = new Set<string>()
  const stateOf = new Map<string, Promise<string | null>>()
  const slotted = (t: Target) => t.slot !== undefined && deps.admit !== undefined
  const busyWhy = async (t: Target, limited = true): Promise<string | null> => {
    if (slotted(t)) {
      let p = stateOf.get(t.name)
      if (p === undefined) stateOf.set(t.name, (p = deps.admit!(t)))
      const why = await p
      if (why !== null) {
        busy.set(t.name, why)
        atLimit.delete(t.name)
        return why
      }
    }
    // A LIMITED TARGET at its limit is busy for this run too (never on the manual route)
    const full = limited ? fullWhy(t) : null
    if (full !== null) {
      busy.set(t.name, full)
      atLimit.add(t.name)
    }
    return full
  }
  /** The in-flight hint of a limited target: why it is full, or null. */
  const fullWhy = (t: Target): string | null => deps.full?.(t) ?? null
  /** Not left out: not parked, not refused, not busy, and not full by the hint. */
  const open = (t: Target): boolean => !deps.isParked(t.name) && !refused.has(t.name) && !busy.has(t.name) && fullWhy(t) === null
  // one limit reason is said once, for every target it holds for (one unreadable folder, one count)
  const busyList = () => {
    const entries: { names: string[]; why: string; limit: boolean }[] = []
    for (const [n, w] of busy) {
      const same = atLimit.has(n) ? entries.find((e) => e.limit && e.why === w) : undefined
      if (same !== undefined) same.names.push(n)
      else entries.push({ names: [n], why: w, limit: atLimit.has(n) })
    }
    return entries.map((e) => (e.limit ? `${e.names.join(', ')}: full (${e.why})` : `${e.names[0]}: ${e.why}`)).join('; ')
  }
  const noRoom = () => {
    const limits = [...busy.keys()].filter((n) => atLimit.has(n)).length
    return limits === 0 ? 'has a free slot' : limits === busy.size ? 'has room under its limit' : 'has a free slot or room under its limit'
  }
  /** THE WALK: the index in `ts` of the first target that takes the run (not parked, not refused,
   *  not busy), or -1. Slot targets next to each other are asked together; the walk stops at the
   *  first group with a taker, so nothing after it is asked. */
  const firstTaker = async (ts: readonly Target[]): Promise<number> => {
    for (let k = 0; k < ts.length; ) {
      let j = k + 1
      if (slotted(ts[k]!)) while (j < ts.length && slotted(ts[j]!)) j++
      const takes = await Promise.all(ts.slice(k, j).map(async (t) => !deps.isParked(t.name) && (await refusedWhy(t)) === null && (await busyWhy(t)) === null))
      const i = takes.indexOf(true)
      if (i >= 0) return k + i
      k = j
    }
    return -1
  }
  /** The targets of a run the target at `k` of `ts` takes: it, then the later ones not left out
   *  (remoteRun asks each in turn, only when the ones before it fail before the start). */
  const from = (ts: readonly Target[], k: number): Target[] => [ts[k]!, ...ts.slice(k + 1).filter(open)]
  // THE WHOLE-SUITE ESTIMATE of a run that never runs here: the slot targets it would take too long on
  // are left out; null when every target is left out, with why
  const maxMin = o.neverLocalMaxMin ?? NEVER_LOCAL_MAX_MIN
  const estimated = (ts: Target[]): { kept: Target[]; why: string | null } => {
    if (nv === null || !ts.some((t) => t.slot !== undefined)) return { kept: ts, why: null }
    if (nv.cpuSeconds === undefined) {
      deps.say?.('dvitest: neverLocal gave no cpuSeconds, so no time bound (neverLocalMaxMin) applies to this run')
      return { kept: ts, why: null }
    }
    const over: string[] = []
    const kept = ts.filter((t) => {
      if (t.slot === undefined) return true
      const min = estimateMin(nv.cpuSeconds!, t.slot, deps.setupS?.(t.name) ?? DEFAULT_SETUP_S)
      if (min <= maxMin) return true
      over.push(`${t.name}: about ${Math.round(min)} min`)
      return false
    })
    return { kept, why: kept.length > 0 ? null : `every target would take over ${maxMin} min (${over.join('; ')}); run the whole suite in CI (push the branch)` }
  }
  if (route === 'manual') {
    if (named === '') return local('no DVITEST_TARGET')
    const t = targets.find((x) => x.name === named)!
    if (t.paused === true) return local(`target "${named}" is paused`, false, 'paused')
    if (t.maxFiles !== undefined) {
      const n = (await runFiles()).length
      if (!sized(t, n)) return local(`the run has ${n} test file${n === 1 ? '' : 's'}, and target "${named}" takes 1 to ${t.maxFiles}`, false, 'maxFiles')
    }
    const failed = await needs()
    if (failed !== null) return failed
    const missing = lacks(t)
    if (missing.length > 0) return local(`target "${named}" lacks ${missing.join(', ')}`, false, `traits: ${missing.join(', ')}`)
    const reason = await keepHere()
    if (reason !== null) return local(never === null ? reason : `localOnly: ${reason}`, false, `localOnly: ${reason}`)
    const long = estimated([t]).why
    if (long !== null) return local(long, false, 'estimate')
    const no = await refusedWhy(t)
    if (no !== null) return { kind: 'refused', target: t.name, reason: no }
    const full = await busyWhy(t, false)
    if (full !== null) return local(`target "${named}" has no free slot (${full})`, false, 'slot busy')
    return { kind: 'remote', targets: [t] }
  }
  // THE AUTO ROUTE. First the run is fitted to the targets (paused, size, traits, localOnly): a run
  // that fits none stays here, quietly unless it needs this machine to lack nothing it lacks
  let fit = targets.filter((t) => t.paused !== true)
  if (fit.length === 0) return local('every target is paused', true, 'paused')
  if (fit.some((t) => t.maxFiles !== undefined)) {
    const n = (await runFiles()).length
    fit = fit.filter((t) => sized(t, n))
    if (fit.length === 0) return local(`no target takes a run of ${n} test file${n === 1 ? '' : 's'}`, true, 'maxFiles')
  }
  const failed = await needs()
  if (failed !== null) return failed
  const localFits = need.every((x) => deps.localTraits.includes(x))
  let withTraits = fit.filter((t) => lacks(t).length === 0)
  if (withTraits.length === 0) {
    const none = need.filter((x) => !fit.some((t) => (t.traits ?? []).includes(x)))
    const missing = (none.length > 0 ? none : need).join(', ')
    return local(`no target has ${missing}`, localFits, `traits: ${missing}`)
  }
  const reason = await keepHere()
  if (reason !== null) return local(never === null ? reason : `localOnly: ${reason}`, false, `localOnly: ${reason}`)
  /** A remote choice, with what it would wait for if every target is full at the send: the targets
   *  it fits that the policy did not refuse, and whether it may run here. */
  const waitOn = (c: RouteChoice): RouteChoice => (WAIT_ON.set(c, { fit: withTraits.filter((t) => !refused.has(t.name)), fitsHere: localFits }), c)
  const est = estimated(withTraits)
  if (est.why !== null) return local(est.why, false, 'estimate')
  withTraits = est.kept
  // A BIG RUN goes to a quiet preferred target before the queue is asked (preferFiles)
  if (withTraits.some((t) => t.preferFiles !== undefined)) {
    const n = (await runFiles()).length
    let preferred: Target | undefined
    let preferRefused = false
    for (const t of withTraits) {
      if (t.preferFiles === undefined || n < t.preferFiles || deps.isParked(t.name)) continue
      // the policy before the claim: a refused target is never claimed
      if ((await refusedWhy(t)) !== null) {
        preferRefused = true
        continue
      }
      if (deps.claim?.(t.name) !== true || (await busyWhy(t)) !== null) continue
      preferred = t
      break
    }
    // the other healthy targets the run fits follow it (but one found busy or refused): a failure
    // there moves on
    const rest = withTraits.filter((t) => t !== preferred && open(t))
    if (preferred !== undefined) return waitOn({ kind: 'remote', targets: [preferred, ...rest], routedBy: 'preferFiles' })
    // a preferred target the policy refused: the run walks the other targets it fits, as it does
    // when the preferred one fails before the run starts; with none taking it, it goes on to the
    // queue and the wait, as any run (a busy one is asked again there)
    if (preferRefused && rest.length > 0) {
      const k = await firstTaker(rest)
      if (k >= 0) return waitOn({ kind: 'remote', targets: from(rest, k), routedBy: 'preferFiles' })
    }
  }
  // Then the queue: a run that may run here (it needs no trait this machine lacks, and neverLocal
  // gave no reason) and has a free local slot stays; only a run that fits a target and has no slot
  // here says that no target answers
  if (localFits && never === null && (await deps.localSlotFree())) return local('a local slot is free', true, 'local slot free')
  // THE WALK, in order, to the first target that takes the run
  const k = await firstTaker(withTraits)
  if (k >= 0) return waitOn({ kind: 'remote', targets: from(withTraits, k) })
  // a refused target is never waited for; when every target is refused, so is the run
  const waitable = withTraits.filter((t) => !refused.has(t.name))
  if (waitable.length === 0) {
    const last = withTraits[withTraits.length - 1]!
    return { kind: 'refused', target: last.name, reason: refused.get(last.name)! }
  }
  const why = busy.size > 0 ? `no target ${noRoom()} (${busyList()})` : need.length > 0 ? `no healthy target has ${need.join(', ')}` : 'no healthy target'
  return { kind: 'local', reason: why, quiet: false, stay: 'no healthy target', fit: waitable, fitsHere: localFits }
}
