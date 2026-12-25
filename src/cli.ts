// `dvitest run [vitest options] [filters]`: `vitest run` with the dvitest pool and the queue, for
// a project whose config does not name them. `dvitest status`: what the queue holds now. `dvitest
// targets`: the machines this computer's machine file names. With `--json`, each prints its state
// as one JSON object (`schema: 1`) for a tool, read from `--queue-dir DIR` when given.
//
// The arguments are parsed by vitest's own CLI definition (createCLI), so unknown options,
// `--help` and `--version` behave exactly as in `vitest run`.
//
// The pool goes in the way `vitest run --pool X` goes in: as the CLI option `pool`. vitest
// hands the CLI options to the root config, to inline projects AND to projects with their
// own config file (viteOverrides reach only the first two). vitest merges CLI options with a
// deep merge that copies a plain object INTO an existing value and never replaces a string
// with it, so the pool is an instance of a class (CliPool): the merge then assigns it as a
// whole, over a config's `pool: 'threads'` too, as it assigns the string from `--pool`.
//
// The inner worker per project is the one `vitest run` with the same arguments would use:
// `--pool forks|threads` if given, else the pool each project resolves to (found by
// resolving the config once before the run). A project that already sets `pool: dvitest()`
// keeps its own dvitest pool. Around the run it does what vitest's own CLI
// does: normalizeCliOptions, then ctx.exit() unless the server is kept (watch mode).
//
// The queue goes in as a plugin, in the vite overrides: it needs no config. A config that has
// the dvitest plugin already keeps its own (the first dvitest plugin to see the run adds the
// queue, and the config's plugins come first), so a run is admitted once.
import { existsSync } from 'node:fs'
import { posix } from 'node:path'
import { createCLI, resolveConfig, startVitest } from 'vitest/node'
import type { CliOptions, PoolOptions, PoolRunnerInitializer, PoolWorker } from 'vitest/node'
import { dvitest, POOL_NAME, type DvitestWorker } from './index.js'
import { queuePlugin } from './plugin.js'
import { CHILD_ENV } from './queue/config.js'
import { notAnswering, targetStates } from './remote/health.js'
import { machineLimits, readLimitsFile, readMachineFile } from './remote/machine.js'

export interface CliDeps {
  /** The pool factory. Tests pass a wrapped one to count createPoolWorker calls. */
  pool: typeof dvitest
}

export const USAGE = 'usage: dvitest run [vitest options] [filters]\n       dvitest status [--json] [--queue-dir DIR]\n       dvitest targets [--json [--queue-dir DIR]]'

type LooseOptions = CliOptions & Record<string, any>

/** A copy of what vitest's CLI does to its options before startVitest (vitest 5.1). */
export function normalizeCliOptions(cliFilters: string[], argv: LooseOptions): LooseOptions {
  if (argv.exclude) {
    argv.cliExclude = Array.isArray(argv.exclude) ? argv.exclude : [argv.exclude]
    delete argv.exclude
  }
  if (cliFilters.some((filter) => filter.includes(':'))) argv.includeTaskLocation ??= true
  if (typeof argv.typecheck?.only === 'boolean') argv.typecheck.enabled ??= true
  if (argv.clearCache || argv.listTags) {
    argv.watch = false
    argv.run = true
  }
  return argv
}

/** vitest's CLI normalizes filters with pathe; on these inputs this is the same. */
function normalizeFilter(filter: string): string {
  return posix.normalize(filter.replace(/\\/g, '/'))
}

const WORKERS: readonly string[] = ['forks', 'threads']

/**
 * The dvitest pool `dvitest run` passes: a class instance, so vitest's CLI-option merge
 * assigns it whole (see the header). It hands each project's workers to that project's pool.
 */
export class CliPool implements PoolRunnerInitializer {
  readonly name = POOL_NAME
  constructor(private readonly poolFor: (projectName: string) => PoolRunnerInitializer) {}

  createPoolWorker(options: PoolOptions): PoolWorker {
    return this.poolFor(options.project.name).createPoolWorker(options)
  }
}

interface ResolvedProjectEntry {
  projectConfig: { name: string; pool: string; poolRunner?: PoolRunnerInitializer }
}

const label = (name: string) => (name ? `project "${name}"` : 'the config')

/**
 * The pool of each project, by project name, as the config resolves it: a dvitest pool of
 * the project's own worker kind, or the project's own dvitest pool if it already sets one.
 */
async function configuredPools(
  options: LooseOptions,
  pools: Record<DvitestWorker, PoolRunnerInitializer>,
): Promise<Map<string, PoolRunnerInitializer>> {
  const resolved = ((await resolveConfig(structuredClone(options))) as unknown as {
    test: { resolvedProjects?: ResolvedProjectEntry[] }
  }).test
  const byProject = new Map<string, PoolRunnerInitializer>()
  for (const { projectConfig: { name, pool, poolRunner } } of resolved.resolvedProjects ?? []) {
    if (poolRunner) {
      if (poolRunner.name !== POOL_NAME) {
        throw new Error(`dvitest run: ${label(name)} sets the custom pool "${poolRunner.name}". dvitest run cannot wrap a pool that is not dvitest.`)
      }
      byProject.set(name, poolRunner)
    } else if (WORKERS.includes(pool)) {
      byProject.set(name, pools[pool as DvitestWorker])
    } else {
      throw new Error(`dvitest run: ${label(name)} sets pool "${pool}". dvitest runs only "forks" and "threads" workers.`)
    }
  }
  return byProject
}

/** The value for the CLI option `pool`, or `undefined` to leave the run as it is. */
async function poolOption(options: LooseOptions, deps: CliDeps): Promise<CliPool | DvitestWorker | undefined> {
  const asked = options.pool as string | undefined
  if (asked !== undefined && typeof asked !== 'string') throw new Error('dvitest run: --pool takes a name')
  if (asked !== undefined) deps.pool({ worker: asked as DvitestWorker }) // refuses vm and unknown pools
  // under the recursion marker, the plain pools: run as vitest run would
  if (process.env[CHILD_ENV] === '1') return asked as DvitestWorker | undefined
  const forks = deps.pool({ worker: 'forks' })
  const threads = deps.pool({ worker: 'threads' })
  if (typeof forks === 'string' || typeof threads === 'string') return asked as DvitestWorker | undefined
  const pools = { forks, threads }
  if (asked !== undefined) {
    const pool = pools[asked as DvitestWorker]
    return new CliPool(() => pool)
  }
  const byProject = await configuredPools(options, pools)
  return new CliPool((projectName) => {
    const pool = byProject.get(projectName)
    // A project a plugin adds during the run (injectTestProjects) was not in the config read
    // before the run, so its pool is not known here. Fail; never guess a worker.
    if (!pool) {
      throw new Error(
        `dvitest run: ${label(projectName)} was added during the run, so dvitest run does not know its pool. ` +
          `Run it with --pool forks or --pool threads, or set pool: dvitest() in the config.`,
      )
    }
    return pool
  })
}

async function start(filters: string[], options: LooseOptions, deps: CliDeps): Promise<void> {
  try {
    const cliOptions = normalizeCliOptions(filters, options)
    const pool = await poolOption(cliOptions, deps)
    if (pool === undefined) delete cliOptions.pool
    else cliOptions.pool = pool
    // under the recursion marker too: the queue then takes no slot (the run is nested) but
    // journals the run, and a config's own dvitest plugin, first in line, runs its policy
    const plugins = [queuePlugin()]
    const ctx = await startVitest(filters.map(normalizeFilter), cliOptions, { plugins })
    if (!ctx.shouldKeepServer()) await ctx.exit()
  } catch (error) {
    console.error('\n dvitest run: Startup Error\n')
    console.error(error)
    console.error('\n')
    process.exitCode ??= 1
    process.exit()
  }
}

/** A folder given to --queue-dir: not empty, and never a flag (`--queue-dir --json`). */
const folder = (v: string): boolean => v !== '' && !v.startsWith('--')

/** `--json` and `--queue-dir DIR` (or `--queue-dir=DIR`); null on anything else. */
function stateFlags(argv: string[]): { json: boolean; queueDir?: string } | null {
  let json = false
  let queueDir: string | undefined
  for (let k = 0; k < argv.length; k++) {
    const a = argv[k]!
    if (a === '--json') json = true
    else if (a === '--queue-dir' && k + 1 < argv.length && folder(argv[k + 1]!)) queueDir = argv[++k]
    else if (a.startsWith('--queue-dir=') && folder(a.slice('--queue-dir='.length))) queueDir = a.slice('--queue-dir='.length)
    else return null
  }
  return queueDir === undefined ? { json } : { json, queueDir }
}

const usage = (): void => {
  process.stderr.write(`${USAGE}\n`)
  process.exitCode = 2
}

/** `dvitest status`: the held slots, the waiting runs and 24 h of waits, from the queue folder
 *  the run would use (--queue-dir, else DVITEST_QUEUE_DIR, else ~/.dvitest/queue). `--json`: the
 *  slots and the waiting runs as data (queue/status.ts). */
async function status(argv: string[]): Promise<void> {
  const f = stateFlags(argv)
  if (f === null) return usage()
  const q = await import('./queue/index.js')
  const cfg = q.queueConfig(f.queueDir === undefined ? {} : { dir: f.queueDir }, process.env)
  if (f.json) {
    process.stdout.write(`${JSON.stringify(q.queueState(cfg))}\n`)
    return
  }
  if (!cfg.enabled) {
    process.stdout.write(`the queue is off: ${cfg.offReason}\n`)
    return
  }
  process.stdout.write(`${q.statusReport(cfg.dir, cfg.budget)}\n`)
}

/** `dvitest targets`: this computer's machine file (remote/machine.ts) and each target in it, and
 *  whether it is parked (remote/health.ts: `park` null, `{ until }`, or "unknown" when the park file
 *  cannot be read) and its last health check (`health`: the check a run made, or "unknown"; a read
 *  makes none). Exit 1 when the file is there and not used. `--json`: the same, with what this
 *  machine has in flight on each target (queue/inflight.ts); `inFlight` is null when the queue is
 *  off. THE LIMITS FILE beside it (remote/machine.ts) is shown when it is there: its path, each
 *  target's maxInFlight, what it ignored, or why it is not used (a broken limits file is not an
 *  error: the run sends as with none). */
async function targets(argv: string[]): Promise<void> {
  const flags = stateFlags(argv)
  if (flags === null || (!flags.json && flags.queueDir !== undefined)) return usage()
  const f = readMachineFile(process.env)
  const states = targetStates(f.targets, process.env)
  const lf = readLimitsFile(process.env, undefined, f)
  const lim = machineLimits(lf, f.targets)
  const there = lf.path !== null && existsSync(lf.path)
  if (flags.json) {
    const q = await import('./queue/index.js')
    const cfg = q.queueConfig(flags.queueDir === undefined ? {} : { dir: flags.queueDir }, process.env)
    const flying = cfg.enabled ? q.listInFlight(cfg.dir) : null
    const body = {
      schema: q.STATE_SCHEMA,
      file: f.path,
      problem: f.problem,
      queue: cfg.enabled ? { enabled: true, dir: cfg.dir } : { enabled: false, offReason: cfg.offReason, dir: cfg.dir },
      unreadable: flying === null ? null : flying.unreadable,
      limits: { file: lf.path, there, problem: lf.problem, maxInFlight: lim.maxInFlight, ignored: lim.ignored },
      targets: f.targets.map((t, i) => ({
        name: t.name,
        transport: String(t.transport),
        host: t.host ?? null,
        traits: t.traits ?? [],
        maxFiles: t.maxFiles ?? null,
        maxInFlight: lim.maxInFlight[t.name] ?? null,
        paused: t.paused === true,
        park: states[i]!.park,
        health: states[i]!.health,
        inFlight: flying === null ? null : flying.runs.filter((r) => r.target === t.name),
      })),
    }
    process.stdout.write(`${JSON.stringify(body)}\n`)
    if (f.problem !== null) process.exitCode = 1
    return
  }
  const out = (l: string): void => {
    process.stdout.write(`${l}\n`)
  }
  const limitsLine = () => (lf.problem === null ? `limits file: ${lf.path}` : `limits file: ${lf.path} is not used (${lf.problem}) — no limits`)
  if (f.path === null) return out('no machine file: no HOME and no XDG_CONFIG_HOME')
  if (f.problem !== null) {
    out(`machine file: ${f.path} is not used (${f.problem}) — no machine targets`)
    process.exitCode = 1
    return
  }
  if (f.targets.length === 0 && !existsSync(f.path)) {
    out(`machine file: ${f.path} (not there: no machine targets)`)
    // a limits file there is still named, broken or not (as --json does)
    if (there) out(limitsLine())
    return
  }
  out(`machine file: ${f.path}`)
  if (there) out(limitsLine())
  f.targets.forEach((t, i) => {
    const traits = (t.traits ?? []).length > 0 ? `traits ${(t.traits ?? []).join(', ')}` : 'no traits'
    const p = states[i]!.park
    const parked = p === null ? '' : p === 'unknown' ? ', parked: unknown' : `, parked (${Math.max(1, Math.ceil((p.until - Date.now()) / 60_000))} min left)`
    const h = states[i]!.health
    // "not answering" only when it did not answer; one that answered and could not take a run is "not usable"
    const health = h === 'unknown' || h.ok ? '' : `, ${notAnswering(h.reason) ? 'not answering' : 'not usable'} since ${h.since}${h.reason === undefined ? '' : ` (${h.reason})`}`
    const n = lim.maxInFlight[t.name]
    out(`  ${t.name}: ${String(t.transport)} to ${t.host ?? '?'}, ${traits}, maxFiles ${t.maxFiles ?? 'any'}${n === undefined ? '' : `, maxInFlight ${n}`}${t.paused === true ? ', paused' : ''}${parked}${health}`)
  })
  for (const why of lim.ignored) out(`  ignored: ${why}`)
}

export async function runCli(argv: string[], deps: CliDeps = { pool: dvitest }): Promise<void> {
  if (argv[0] === 'status') return status(argv.slice(1))
  if (argv[0] === 'targets') return targets(argv.slice(1))
  if (argv[0] !== 'run') return usage()
  let started: Promise<void> | undefined
  try {
    const cli = createCLI()
    const run = cli.commands.find((command) => command.name === 'run')
    if (!run) throw new Error('dvitest run: this vitest has no run command')
    run.action((filters: string[], options: LooseOptions) => {
      // as vitest's own run action: "run --watch" is still watch mode
      options.run = !options.watch
      started = start(filters, options, deps)
      return started
    })
    // checks unknown options, prints --help / --version and stops, as vitest does
    cli.parse(['node', 'dvitest', ...argv])
  } catch (error) {
    console.error(error instanceof Error ? `dvitest run: ${error.message}` : error)
    process.exitCode = 1
    return
  }
  await started
}
