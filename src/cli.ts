// `dvitest run [vitest options] [filters]`: `vitest run` with the dvitest pool, for a project
// whose config does not name it.
//
// The pool goes in through viteOverrides `{ test: { pool } }`, never as a CLI option: vitest
// merges CLI options into the config with a deep merge that never replaces a string with an
// object, so a pool object passed as a CLI option is dropped whenever the config names a
// pool (`pool: 'threads'`). viteOverrides wins over every config shape, projects included.
//
// The inner worker is the one the user asked for: `--pool forks|threads` if given, else the
// pool the config resolves to. Around the run it does what vitest's own CLI does:
// normalizeCliOptions, then ctx.exit() unless the server is kept (watch mode).
import { posix } from 'node:path'
import { parseCLI, resolveConfig, startVitest } from 'vitest/node'
import type { ViteUserConfig } from 'vitest/config'
import type { CliOptions } from 'vitest/node'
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

/**
 * The inner worker: `--pool` if given, else the pool the config resolves to. `null` means
 * the config already uses dvitest, and the run needs no override.
 */
async function chooseWorker(options: LooseOptions): Promise<DvitestWorker | null> {
  if (typeof options.pool === 'string') return options.pool as DvitestWorker
  const resolved = (await resolveConfig(structuredClone(options))).test as
    | { pool?: string; poolRunner?: { name: string } }
    | undefined
  const runner = resolved?.poolRunner
  if (runner) {
    if (runner.name === POOL_NAME) return null
    throw new Error(`dvitest run: the config sets the custom pool "${runner.name}". dvitest run cannot wrap a custom pool.`)
  }
  return (resolved?.pool ?? 'forks') as DvitestWorker
}

export async function runCli(argv: string[], deps: CliDeps = { pool: dvitest }): Promise<void> {
  if (argv[0] !== 'run') {
    process.stderr.write(`${USAGE}\n`)
    process.exitCode = 2
    return
  }
  try {
    const { filter, options } = parseCLI(['vitest', ...argv])
    const cliOptions = normalizeCliOptions(filter, options as LooseOptions)
    const worker = await chooseWorker(cliOptions)
    delete cliOptions.pool
    const viteOverrides: ViteUserConfig = worker === null ? {} : { test: { pool: deps.pool({ worker }) } }
    const ctx = await startVitest(filter.map(normalizeFilter), cliOptions, viteOverrides)
    if (!ctx.shouldKeepServer()) await ctx.exit()
  } catch (error) {
    console.error('\n dvitest run: Startup Error\n')
    console.error(error)
    console.error('\n')
    process.exitCode ??= 1
    process.exit()
  }
}
