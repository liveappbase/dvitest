// `dvitest run [vitest options] [filters]`: `vitest run` with the dvitest pool, for a project
// whose config does not name it.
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
// resolving the config once before the run). Around the run it does what vitest's own CLI
// does: normalizeCliOptions, then ctx.exit() unless the server is kept (watch mode).
import { posix } from 'node:path'
import { createCLI, resolveConfig, startVitest } from 'vitest/node'
import type { CliOptions, PoolOptions, PoolRunnerInitializer, PoolWorker } from 'vitest/node'
import { dvitest, POOL_NAME, type DvitestWorker } from './index.js'

export interface CliDeps {
  /** The pool factory. Tests pass a wrapped one to count createPoolWorker calls. */
  pool: typeof dvitest
}

export const USAGE = 'usage: dvitest run [vitest options] [filters]'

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
 * assigns it whole (see the header). It picks the inner worker per project.
 */
export class CliPool implements PoolRunnerInitializer {
  readonly name = POOL_NAME
  constructor(
    private readonly pools: Record<DvitestWorker, PoolRunnerInitializer>,
    private readonly workerFor: (projectName: string) => DvitestWorker,
  ) {}

  createPoolWorker(options: PoolOptions): PoolWorker {
    return this.pools[this.workerFor(options.project.name)].createPoolWorker(options)
  }
}

interface ResolvedProjectEntry {
  projectConfig: { name: string; pool: string; poolRunner?: { name: string } }
}

/**
 * The inner worker of each project, by project name, as the config resolves it. `null`
 * means every project already uses a dvitest pool, and the run needs no override.
 */
async function configuredWorkers(options: LooseOptions): Promise<Map<string, DvitestWorker> | null> {
  const resolved = ((await resolveConfig(structuredClone(options))) as unknown as {
    test: { resolvedProjects?: ResolvedProjectEntry[] }
  }).test
  const entries = resolved.resolvedProjects ?? []
  const runners = entries.filter((e) => e.projectConfig.poolRunner)
  if (entries.length > 0 && runners.length === entries.length && runners.every((e) => e.projectConfig.poolRunner!.name === POOL_NAME)) {
    return null
  }
  const workers = new Map<string, DvitestWorker>()
  for (const { projectConfig: { name, pool, poolRunner } } of entries) {
    const label = name ? `project "${name}"` : 'the config'
    if (poolRunner) {
      throw new Error(`dvitest run: ${label} sets the custom pool "${poolRunner.name}". dvitest run cannot wrap a custom pool.`)
    }
    if (!WORKERS.includes(pool)) {
      throw new Error(`dvitest run: ${label} sets pool "${pool}". dvitest runs only "forks" and "threads" workers.`)
    }
    workers.set(name, pool as DvitestWorker)
  }
  return workers
}

/** The value for the CLI option `pool`, or `undefined` to leave the run as it is. */
async function poolOption(options: LooseOptions, deps: CliDeps): Promise<CliPool | DvitestWorker | undefined> {
  const asked = options.pool as string | undefined
  if (asked !== undefined && typeof asked !== 'string') throw new Error('dvitest run: --pool takes a name')
  if (asked !== undefined) deps.pool({ worker: asked as DvitestWorker }) // refuses vm and unknown pools
  const forks = deps.pool({ worker: 'forks' })
  const threads = deps.pool({ worker: 'threads' })
  // under the recursion marker dvitest() gives plain pool names: run as vitest run would
  if (typeof forks === 'string' || typeof threads === 'string') return asked as DvitestWorker | undefined
  const pools = { forks, threads }
  if (asked !== undefined) return new CliPool(pools, () => asked as DvitestWorker)
  const workers = await configuredWorkers(options)
  if (workers === null) return undefined
  return new CliPool(pools, (projectName) => workers.get(projectName) ?? 'forks')
}

async function start(filters: string[], options: LooseOptions, deps: CliDeps): Promise<void> {
  try {
    const cliOptions = normalizeCliOptions(filters, options)
    const pool = await poolOption(cliOptions, deps)
    if (pool === undefined) delete cliOptions.pool
    else cliOptions.pool = pool
    const ctx = await startVitest(filters.map(normalizeFilter), cliOptions)
    if (!ctx.shouldKeepServer()) await ctx.exit()
  } catch (error) {
    console.error('\n dvitest run: Startup Error\n')
    console.error(error)
    console.error('\n')
    process.exitCode ??= 1
    process.exit()
  }
}

export async function runCli(argv: string[], deps: CliDeps = { pool: dvitest }): Promise<void> {
  if (argv[0] !== 'run') {
    process.stderr.write(`${USAGE}\n`)
    process.exitCode = 2
    return
  }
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
