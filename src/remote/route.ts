// Where a run goes. Decided once per start of vitest, before anything is sent.
//
// LOCAL, NO QUESTION ASKED: the target role (this IS a remote run) and nested runs; DVITEST_LOCAL=1;
// route "local" or no targets; watch mode, --ui, a snapshot update, coverage, --merge-reports,
// --standalone, browser mode, a blob reporter given here, a selection made from this checkout's
// state (`--changed`, `related`, `--last-failed`: the target's tree is clean at the snapshot and
// has no results cache, so it would pick other files, or none), and any command that is not a run
// (`vitest list`, `vitest bench`, ...). Each of these either needs this machine (a watcher, a
// browser, files written back, its own changes and results) or would lose its meaning on a merge.
//
// MANUAL (the default): the target DVITEST_TARGET names, if it has the run's traits; with no
// DVITEST_TARGET the run is local and says nothing. AUTO: only when every local slot is held, the
// healthy targets with the run's traits, in order; a run that needs a trait this machine lacks
// goes away whatever the queue. Auto is off until a project turns it on.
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

export type RouteChoice = { kind: 'local'; reason: string; quiet: boolean } | { kind: 'remote'; targets: Target[] }

export interface RouteDeps {
  env: Record<string, string | undefined>
  /** This machine's traits: its platform and its CPU type (process.platform, process.arch). */
  localTraits: string[]
  /** Is a local slot free right now? Asked only on the auto route. */
  localSlotFree: () => Promise<boolean>
  isParked: (name: string) => boolean
}

const local = (reason: string, quiet = true): RouteChoice => ({ kind: 'local', reason, quiet })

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
    [typeof shape.selection === 'string', `${shape.selection ?? ''} picks its files from this checkout, so it`],
    [shape.command === null, 'vitest was not started from its command line'],
    [shape.command !== null && shape.command !== 'run', `\`vitest ${shape.command ?? ''}\` is not a run`],
  ]
  const stay = why.find(([c]) => c)
  if (stay !== undefined) return local(`${stay[1]} runs here`, named === '')
  const need = o.requires?.traits ?? []
  const fits = (t: Target) => need.every((x) => (t.traits ?? []).includes(x))
  if (route === 'manual') {
    if (named === '') return local('no DVITEST_TARGET')
    const t = targets.find((x) => x.name === named)!
    if (!fits(t)) return local(`target "${named}" lacks ${need.filter((x) => !(t.traits ?? []).includes(x)).join(', ')}`, false)
    return { kind: 'remote', targets: [t] }
  }
  const pool = targets.filter((t) => fits(t) && !deps.isParked(t.name))
  const localFits = need.every((x) => deps.localTraits.includes(x))
  if (pool.length === 0) {
    return local(need.length > 0 ? `no healthy target has ${need.join(', ')}` : 'no healthy target', !(need.length > 0 && !localFits))
  }
  if (localFits && (await deps.localSlotFree())) return local('a local slot is free')
  return { kind: 'remote', targets: pool }
}
