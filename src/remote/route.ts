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
export type RouteChoice = { kind: 'local'; reason: string; quiet: boolean; stay?: string; fit?: Target[]; fitsHere?: boolean } | { kind: 'remote'; targets: Target[] }

export interface RouteDeps {
  env: Record<string, string | undefined>
  /** This machine's traits: its platform and its CPU type (process.platform, process.arch). */
  localTraits: string[]
  /** Is a local slot free right now? Asked only on the auto route. */
  localSlotFree: () => Promise<boolean>
  isParked: (name: string) => boolean
  /** The run's test files (absolute module ids), one per spec, as vitest globs them from the
   *  command line's filters. Asked only when a rule reads them (maxFiles, traitsFor, localOnly). */
  files?: () => Promise<readonly string[]>
}

/** Set by the machine-file merge (machine.ts) on the options of a project that opted in and whose
 *  machine file is broken: a DVITEST_TARGET no target has may be one of the file's, so the run
 *  stays here (the file's own line said why) instead of failing. A global symbol: another copy of
 *  dvitest reads it. */
export const MACHINE_FILE_BROKEN = Symbol.for('dvitest.machineFileBroken')

const local = (reason: string, quiet = true, stay?: string): RouteChoice => (stay === undefined ? { kind: 'local', reason, quiet } : { kind: 'local', reason, quiet, stay })

export async function chooseRoute(o: RemoteOptions, shape: RunShape, deps: RouteDeps): Promise<RouteChoice> {
  const env = deps.env
  if (env.DVITEST_ROLE === 'target') return local('this run is on a target')
  if (env.DVITEST_CHILD === '1' || (env.DVITEST_QUEUE_HELD !== undefined && env.DVITEST_QUEUE_HELD !== '')) return local('a nested run')
  if (env.DVITEST_LOCAL === '1') return local('DVITEST_LOCAL=1')
  const targets = o.targets ?? []
  const route = o.route ?? 'manual'
  if (route === 'local' || targets.length === 0) return local('no remote route')
  const named = env.DVITEST_TARGET ?? ''
  if (named !== '' && !targets.some((t) => t.name === named)) {
    if ((o as Record<symbol, unknown>)[MACHINE_FILE_BROKEN] === true) return local(`DVITEST_TARGET names "${named}", and the machine file is not used`)
    throw new Error(`dvitest: DVITEST_TARGET names "${named}", but the targets are: ${targets.map((t) => t.name).join(', ')}`)
  }
  // a run that cannot work as a merge, or needs this machine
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
  const stay = why.find(([c]) => c)
  if (stay !== undefined) return local(`${stay[1]} runs here`, named === '')
  // THE RUN'S OWN FILES (globbed once, only when a rule reads them): its size, its traits, and
  // whether it may leave at all
  let globbed: readonly string[] | null = null
  const runFiles = async () => (globbed ??= deps.files === undefined ? [] : await deps.files())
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
    if (reason !== null) return local(reason, false, `localOnly: ${reason}`)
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
  if (reason !== null) return local(reason, false, `localOnly: ${reason}`)
  // Then the queue: a run that may run here (it needs no trait this machine lacks) and has a free
  // local slot stays; only a run that fits a target and has no slot here says that no target answers
  if (localFits && (await deps.localSlotFree())) return local('a local slot is free', true, 'local slot free')
  const pool = withTraits.filter((t) => !deps.isParked(t.name))
  if (pool.length === 0) return { kind: 'local', reason: need.length > 0 ? `no healthy target has ${need.join(', ')}` : 'no healthy target', quiet: false, stay: 'no healthy target', fit: withTraits, fitsHere: localFits }
  return { kind: 'remote', targets: pool }
}
