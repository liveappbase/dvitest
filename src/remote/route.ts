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
}

/** Set by the machine-file merge (machine.ts) on the options of a project that opted in and whose
 *  machine file is broken: a DVITEST_TARGET no target has may be one of the file's, so the run
 *  stays here (the file's own line said why) instead of failing. A global symbol: another copy of
 *  dvitest reads it. */
export const MACHINE_FILE_BROKEN = Symbol.for('dvitest.machineFileBroken')
/** Set with it: the machine file's own line (why it is not used), for a run that never runs here. */
export const MACHINE_FILE_PROBLEM = Symbol.for('dvitest.machineFileProblem')

const local = (reason: string, quiet = true, stay?: string): RouteChoice => (stay === undefined ? { kind: 'local', reason, quiet } : { kind: 'local', reason, quiet, stay })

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
      if (despite !== null) note = `dvitest: this run runs here despite neverLocal (${despite}), because DVITEST_LOCAL=1`
    } catch (e) {
      note = `dvitest: this run runs here because DVITEST_LOCAL=1, and ${(e as Error).message.replace(/^dvitest: /, '')}`
    }
    return note === null ? local('DVITEST_LOCAL=1') : { kind: 'local', reason: 'DVITEST_LOCAL=1', quiet: true, note }
  }
  const targets = o.targets ?? []
  const route = o.route ?? 'manual'
  if (route === 'local' || targets.length === 0) {
    // NO TARGET: a run that never runs here has nowhere to go
    const never = stay === undefined ? await neverHere(o, runFiles) : null
    if (never === null) return local('no remote route')
    const problem = (o as Record<symbol, unknown>)[MACHINE_FILE_PROBLEM]
    const why = route === 'local' ? "no targets: the route is 'local'" : typeof problem === 'string' ? `no targets: ${problem}` : 'no targets'
    return { kind: 'local', reason: why, quiet: false, never }
  }
  const named = env.DVITEST_TARGET ?? ''
  if (named !== '' && !targets.some((t) => t.name === named)) {
    if ((o as Record<symbol, unknown>)[MACHINE_FILE_BROKEN] === true) return local(`DVITEST_TARGET names "${named}", and the machine file is not used`)
    throw new Error(`dvitest: DVITEST_TARGET names "${named}", but the targets are: ${targets.map((t) => t.name).join(', ')}`)
  }
  if (stay !== undefined) return local(`${stay} runs here`, named === '')
  const never = await neverHere(o, runFiles)
  const c = await fitted(o, deps, targets, route, named, never, runFiles)
  if (never === null) return c
  if (c.kind === 'remote') return { ...c, never, routedBy: c.routedBy ?? `neverLocal: ${never}` }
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
async function neverHere(o: RemoteOptions, runFiles: () => Promise<readonly string[]>): Promise<string | null> {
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
  return typeof r === 'string' ? r : 'neverLocal did not return a reason or nothing'
}

/** The route of a run that may leave: fitted to the targets, then the queue. With `never` set the
 *  run has no local-slot stay. */
async function fitted(o: RemoteOptions, deps: RouteDeps, targets: Target[], route: string, named: string, never: string | null, runFiles: () => Promise<readonly string[]>): Promise<RouteChoice> {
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
  const withTraits = fit.filter((t) => lacks(t).length === 0)
  if (withTraits.length === 0) {
    const none = need.filter((x) => !fit.some((t) => (t.traits ?? []).includes(x)))
    const missing = (none.length > 0 ? none : need).join(', ')
    return local(`no target has ${missing}`, localFits, `traits: ${missing}`)
  }
  const reason = await keepHere()
  if (reason !== null) return local(never === null ? reason : `localOnly: ${reason}`, false, `localOnly: ${reason}`)
  // A BIG RUN goes to a quiet preferred target before the queue is asked (preferFiles)
  if (withTraits.some((t) => t.preferFiles !== undefined)) {
    const n = (await runFiles()).length
    const quiet = (t: Target) => !deps.isParked(t.name) && deps.claim?.(t.name) === true
    const preferred = withTraits.find((t) => t.preferFiles !== undefined && n >= t.preferFiles && quiet(t))
    // the other healthy targets the run fits follow it: a failure or a refusal there moves on
    if (preferred !== undefined) return { kind: 'remote', targets: [preferred, ...withTraits.filter((t) => t !== preferred && !deps.isParked(t.name))], routedBy: 'preferFiles' }
  }
  // Then the queue: a run that may run here (it needs no trait this machine lacks, and neverLocal
  // gave no reason) and has a free local slot stays; only a run that fits a target and has no slot
  // here says that no target answers
  if (localFits && never === null && (await deps.localSlotFree())) return local('a local slot is free', true, 'local slot free')
  const pool = withTraits.filter((t) => !deps.isParked(t.name))
  if (pool.length === 0) return { kind: 'local', reason: need.length > 0 ? `no healthy target has ${need.join(', ')}` : 'no healthy target', quiet: false, stay: 'no healthy target', fit: withTraits, fitsHere: localFits }
  return { kind: 'remote', targets: pool }
}
