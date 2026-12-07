// `dvitest run [vitest options] [filters]`: `vitest run` with the dvitest pool and the queue, for
// a project whose config does not name them. `dvitest status`: what the queue holds now. `dvitest
// targets`: the machines this computer's machine file names.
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
import { readMachineFile } from './remote/machine.js'

export interface CliDeps {
  /** The pool factory. Tests pass a wrapped one to count createPoolWorker calls. */
  pool: typeof dvitest
}

export const USAGE = 'usage: dvitest run [vitest options] [filters]\n       dvitest status\n       dvitest targets'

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

/** `dvitest status`: the held slots, the waiting runs and 24 h of waits, from the queue folder
 *  the run would use (DVITEST_QUEUE_DIR, else ~/.dvitest/queue). */
async function status(argv: string[]): Promise<void> {
  if (argv.length > 0) {
    process.stderr.write(`${USAGE}\n`)
    process.exitCode = 2
    return
  }
  const q = await import('./queue/index.js')
  const cfg = q.queueConfig({}, process.env)
  if (!cfg.enabled) {
    process.stdout.write(`the queue is off: ${cfg.offReason}\n`)
    return
  }
  process.stdout.write(`${q.statusReport(cfg.dir, cfg.budget)}\n`)
}

/** `dvitest targets`: this computer's machine file (remote/machine.ts) and each target in it. Exit
 *  1 when the file is there and not used. */
function targets(argv: string[]): void {
  if (argv.length > 0) {
    process.stderr.write(`${USAGE}\n`)
    process.exitCode = 2
    return
  }
  const f = readMachineFile(process.env)
  const out = (l: string): void => {
    process.stdout.write(`${l}\n`)
  }
  if (f.path === null) return out('no machine file: no HOME and no XDG_CONFIG_HOME')
  if (f.problem !== null) {
    out(`machine file: ${f.path} is not used (${f.problem}) — no machine targets`)
    process.exitCode = 1
    return
  }
  if (f.targets.length === 0 && !existsSync(f.path)) return out(`machine file: ${f.path} (not there: no machine targets)`)
  out(`machine file: ${f.path}`)
  for (const t of f.targets) {
    const traits = (t.traits ?? []).length > 0 ? `traits ${(t.traits ?? []).join(', ')}` : 'no traits'
    out(`  ${t.name}: ${String(t.transport)} to ${t.host ?? '?'}, ${traits}, maxFiles ${t.maxFiles ?? 'any'}${t.paused === true ? ', paused' : ''}`)
  }
}

export async function runCli(argv: string[], deps: CliDeps = { pool: dvitest }): Promise<void> {
  if (argv[0] === 'status') return status(argv.slice(1))
  if (argv[0] === 'targets') return targets(argv.slice(1))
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
