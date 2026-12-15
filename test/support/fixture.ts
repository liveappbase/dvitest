// The test helper. Every cell runs the fixture project on a FRESH TEMP COPY (a `-u` run
// rewrites and deletes snapshots), in a child process: node + this repo's own vitest, or
// node + dvitest's CLI. Comparisons are always run-vs-run; no golden files are kept,
// because stack traces carry local paths.
import { spawn, type ChildProcess } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const REPO = realpathSync(fileURLToPath(new URL('../..', import.meta.url)))
const FIXTURES = join(REPO, 'test', 'fixtures')
const TMP_ROOT = join(REPO, '.tmp')
const VITEST_BIN = join(REPO, 'node_modules', 'vitest', 'vitest.mjs')
const DVITEST_BIN = join(REPO, 'dist', 'bin', 'dvitest.js')
const CLI_WITNESS = join(REPO, 'test', 'support', 'cli-witness.mjs')
const WITNESS = join(REPO, 'test', 'support', 'witness.mjs')
const POOL_REPORTER = join(REPO, 'test', 'support', 'pool-reporter.mjs')
const SEAM = join(REPO, 'test', 'support', 'seam.mjs')

export type Worker = 'forks' | 'threads'

export interface ConfigSpec {
  /** A plain built-in pool name in the config. */
  pool?: Worker
  /** `pool: dvitest(opts)`, wrapped by the witness. */
  dvitest?: { worker?: string }
  /** Extra JSON-able test options, merged over the shared base. */
  test?: Record<string, unknown>
  /** Two inline projects that extend the root config: p1 runs a.test.mjs, p2 the other two. */
  projects?: boolean
  /** `plugins: [dvitest(opts)]` (the queue on), wrapped by the witness. */
  plugin?: Record<string, unknown>
}

/**
 * A fresh copy of the `multi` fixture: projects with their own config files. Its committed
 * vitest.config.mjs is used as it is (it names no dvitest pool); the basic fixture's
 * setup-file.mjs is copied in.
 */
export function freshMulti(root: MultiRoot = {}): string {
  const dir = tempDir()
  cpSync(join(FIXTURES, 'multi'), dir, { recursive: true })
  cpSync(join(FIXTURES, 'basic', 'setup-file.mjs'), join(dir, 'setup-file.mjs'))
  if (root.rootPool || root.injectThreadsProject) writeMultiConfig(dir, root)
  return dir
}

export interface MultiRoot {
  /**
   * Give the ROOT config a pool object, which its inline project inherits (packages/a and
   * packages/b keep their own config files): `dvitest` is `pool: dvitest(opts)` wrapped by
   * the witness; `other` is a pool object NOT named dvitest that runs vitest's forks worker.
   */
  rootPool?: { dvitest: { worker?: string } } | 'other'
  /** Also add a project from a plugin's configureVitest hook, during the run. */
  injectThreadsProject?: boolean
}

function writeMultiConfig(dir: string, root: MultiRoot): void {
  const lines = [`import { defineConfig } from 'vitest/config'`]
  let pool = ''
  if (root.rootPool === undefined) {
    // no pool in the root config
  } else if (root.rootPool === 'other') {
    lines.push(`import { ForksPoolWorker } from 'vitest/node'`)
    pool = `pool: { name: 'other', createPoolWorker(o) { const w = new ForksPoolWorker(o); Object.defineProperty(w, 'name', { value: 'other' }); return w } },`
  } else {
    lines.push(`import { witness } from ${JSON.stringify(pathToFileURL(WITNESS).href)}`)
    pool = `pool: witness(${JSON.stringify(root.rootPool.dvitest)}),`
  }
  const plugins = root.injectThreadsProject
    ? `plugins: [{ name: 'inject', async configureVitest({ project, injectTestProjects }) {
        if (project.name !== 'inline') return
        await injectTestProjects({ test: { name: 'injected', pool: 'threads', include: ['packages/b/b.test.mjs'] } })
      } }],`
    : ''
  lines.push(`export default defineConfig({
  ${plugins}
  test: {
    ${pool}
    setupFiles: ['./setup-file.mjs'],
    projects: ['packages/*', { extends: true, test: { name: 'inline', include: ['inline/*.test.mjs'] } }],
  },
})`)
  writeFileSync(join(dir, 'vitest.config.mjs'), lines.join('\n') + '\n')
}

export function tempDir(parent: string = TMP_ROOT): string {
  mkdirSync(parent, { recursive: true })
  const dir = realpathSync(mkdtempSync(join(parent, 'run-')))
  created.push(dir)
  return dir
}

/** Remove `dir` (one the caller made) with the cells' own temp dirs. */
export function registerTemp(dir: string): void {
  created.push(dir)
}

const created: string[] = []

/** A fresh copy of the fixture with its own vitest.config.mjs. */
/**
 * A fresh copy of the `queue` fixture: 12 files in many/, 2 in two/, each calling work.mjs.
 * Its config uses the dvitest PLUGIN (`plugins: [dvitest(opts)]`, wrapped by the witness), the
 * C1 pool form (`pool: dvitest(opts)`), or no dvitest at all.
 */
export interface QueueSpec {
  form?: 'plugin' | 'pool' | 'none'
  /** JSON-able options for dvitest(): worker, queue. */
  opts?: Record<string, unknown>
  /** Add the neutral fixture seam (annotate + policy, test/support/seam.mjs). */
  seam?: boolean
  test?: Record<string, unknown>
  /** Two inline projects: p1 runs many/, p2 runs two/. */
  projects?: boolean
}

export function freshQueueFixture(spec: QueueSpec = {}): string {
  const dir = tempDir()
  cpSync(join(FIXTURES, 'queue'), dir, { recursive: true })
  writeQueueConfig(dir, spec)
  return dir
}

export function writeQueueConfig(dir: string, spec: QueueSpec): void {
  const form = spec.form ?? 'plugin'
  const lines = [`import { defineConfig } from 'vitest/config'`]
  lines.push(`import { witness, witnessPlugin } from ${JSON.stringify(pathToFileURL(WITNESS).href)}`)
  lines.push(`import { seam } from ${JSON.stringify(pathToFileURL(SEAM).href)}`)
  const opts = `{ ...${JSON.stringify(spec.opts ?? {})}${spec.seam ? ', ...seam' : ''} }`
  const plugins = form === 'plugin' ? `plugins: [witnessPlugin(${opts})],` : ''
  const pool = form === 'pool' ? `pool: witness(${opts}),` : ''
  const projects = spec.projects
    ? `projects: [
      { extends: true, test: { name: 'p1', include: ['many/**/*.test.mjs'] } },
      { extends: true, test: { name: 'p2', include: ['two/**/*.test.mjs'] } },
    ],`
    : ''
  // projects that extend the root config CONCATENATE its include, so the root names none then
  const include = spec.projects ? '' : `include: ['many/**/*.test.mjs', 'two/**/*.test.mjs'],`
  lines.push(`export default defineConfig({
  ${plugins}
  test: {
    ${include}
    globalSetup: ['./global-setup.mjs'],
    ...${JSON.stringify(spec.test ?? {})},
    ${pool}
    ${projects}
  },
})`)
  writeFileSync(join(dir, 'vitest.config.mjs'), lines.join('\n') + '\n')
}

export function freshFixture(spec: ConfigSpec = {}, parent?: string): string {
  const dir = tempDir(parent)
  cpSync(join(FIXTURES, 'basic'), dir, { recursive: true })
  writeConfig(dir, spec)
  return dir
}

export function writeConfig(dir: string, spec: ConfigSpec): void {
  const lines = [`import { defineConfig } from 'vitest/config'`, `import { base } from './base.mjs'`]
  let pool = ''
  let plugins = ''
  if (spec.plugin) {
    lines.push(`import { witnessPlugin } from ${JSON.stringify(pathToFileURL(WITNESS).href)}`)
    plugins = `plugins: [witnessPlugin(${JSON.stringify(spec.plugin)})],`
  }
  if (spec.dvitest) {
    lines.push(`import { witness } from ${JSON.stringify(pathToFileURL(WITNESS).href)}`)
    pool = `pool: witness(${JSON.stringify(spec.dvitest)}),`
  } else if (spec.pool) {
    pool = `pool: ${JSON.stringify(spec.pool)},`
  }
  const projects = spec.projects
    ? `projects: [
      { extends: true, test: { name: 'p1', exclude: ['tests/b.test.mjs', 'tests/c.test.mjs'] } },
      { extends: true, test: { name: 'p2', exclude: ['tests/a.test.mjs'] } },
    ],`
    : ''
  lines.push(
    `export default defineConfig({ ${plugins} test: { ...base, ...${JSON.stringify(spec.test ?? {})}, ${pool} ${projects} } })`,
  )
  writeFileSync(join(dir, 'vitest.config.mjs'), lines.join('\n') + '\n')
}

/** A stop to run before the temp dirs go (a helper's processes that write into one: the fake
 *  systemd's monitors and scopes). */
export function onCleanup(stop: () => void): void {
  stops.push(stop)
}
const stops: (() => void)[] = []

/** Remove only the temp dirs this helper created: the registered stops first, then EVERY dir, each
 *  with a few tries (a transient ENOTEMPTY); one it could not remove stays registered for the next
 *  call, and it throws once it has tried them all. */
export function cleanupFixtures(): void {
  for (const stop of stops.splice(0)) {
    try {
      stop()
    } catch {
      /* gone already */
    }
  }
  const failed: string[] = []
  // a copy: a dir that goes leaves the list
  for (const dir of created.slice()) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      created.splice(created.indexOf(dir), 1)
    } catch (e) {
      failed.push(`${dir} (${(e as NodeJS.ErrnoException).code ?? String(e)})`)
    }
  }
  if (failed.length > 0) throw new Error(`cleanupFixtures: could not remove ${failed.join(', ')}`)
}

export type Cli = 'vitest' | 'dvitest' | 'dvitest-witness'

export interface RunOptions {
  cli?: Cli
  args?: string[]
  /** More variables; one given as `undefined` is removed from the run's environment. */
  env?: Record<string, string | undefined>
  timeoutMs?: number
  /** Replace the default reporters (default, json, pool-reporter); no JSON report then. */
  reporters?: string[]
  /** Start `vitest watch` instead of `vitest run`. */
  watch?: boolean
  /** Start `vitest` with NO command (stdin is never a TTY here), as an agent or CI starts it. */
  bare?: boolean
  /** The folder vitest is started in (default: the fixture's top). */
  cwd?: string
}

export interface SetupRecord {
  pid: number
  pool: string | null
  thread: boolean
  childProcess: boolean
  project: string | null
  file: string | null
}

export interface RunResult {
  code: number | null
  signal: NodeJS.Signals | null
  timedOut: boolean
  output: string
  raw: any
  json: any
  globalSetup: number
  setupFiles: SetupRecord[]
  poolCalls: number
  filePools: string[]
  /** The queue journal rows this run's queue dir holds. */
  admits: any[]
  holds: any[]
  /** One per test file of the queue fixture: worker PID, start, end. */
  intervals: [number, number, number][]
  /** DVITEST_QUEUE_HELD as each worker saw it. */
  heldEnv: string[]
  /** "fork" or "thread", per test file of the queue fixture. */
  kinds: string[]
  /** When the user's globalSetup ran (epoch ms). */
  globalSetupAt: number[]
}

function lines(file: string): string[] {
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []
}

export function fixtureEnv(dir: string, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.DVITEST_CHILD
  // the outer vitest run marks its own workers; the fixture run must not inherit that
  delete env.VITEST
  delete env.VITEST_MODE
  delete env.VITEST_POOL_ID
  delete env.VITEST_WORKER_ID
  delete env.TEST
  delete env.DVITEST_QUEUE_HELD
  delete env.DVITEST_QUEUE_DIR
  delete env.DVITEST_QUEUE_SLOTS
  const out: NodeJS.ProcessEnv = {
    ...env,
    NO_COLOR: '1',
    DVITEST_QUEUE_DIR: join(dir, 'queue'),
    DVT_IV: join(dir, 'out.iv'),
    DVT_HELDENV: join(dir, 'out.heldenv'),
    DVT_KIND: join(dir, 'out.kind'),
    DVT_STARTED: join(dir, 'out.started'),
    DVT_GS_TS: join(dir, 'out.gsts'),
    DVT_GS: join(dir, 'out.globalsetup'),
    DVT_SF: join(dir, 'out.setupfile'),
    DVT_CALLS: join(dir, 'out.calls'),
    DVT_FILEPOOL: join(dir, 'out.filepool'),
    ...extra,
  }
  for (const [k, v] of Object.entries(extra)) if (v === undefined) delete out[k]
  return out
}

export function commandFor(cli: Cli): string {
  return cli === 'vitest' ? VITEST_BIN : cli === 'dvitest' ? DVITEST_BIN : CLI_WITNESS
}

/** The argv after `node`: the CLI, `run`, root/config/reporters, then the cell's own args. */
export function runArgs(dir: string, cli: Cli, args: string[], reporters?: string[], watch = false, bare = false): string[] {
  const report = reporters ?? [
    '--reporter=default',
    '--reporter=json',
    `--reporter=${POOL_REPORTER}`,
    `--outputFile.json=${join(dir, 'report.json')}`,
  ]
  return [commandFor(cli), ...(bare ? [] : [watch ? 'watch' : 'run']), '--root', dir, '--config', join(dir, 'vitest.config.mjs'), ...report, ...args]
}

export function spawnRun(dir: string, opts: RunOptions = {}, detached = false): ChildProcess {
  const cli = opts.cli ?? 'vitest'
  return spawn(process.execPath, runArgs(dir, cli, opts.args ?? [], opts.reporters, opts.watch, opts.bare), {
    cwd: opts.cwd ?? dir,
    env: fixtureEnv(dir, opts.env),
    stdio: ['ignore', 'pipe', 'pipe'],
    detached,
  })
}

const OUT_FILES = ['out.globalsetup', 'out.setupfile', 'out.calls', 'out.filepool', 'report.json', 'out.iv', 'out.heldenv', 'out.gsts', 'out.kind', 'out.started']

function jsonLines(file: string): any[] {
  return lines(file).map((l) => JSON.parse(l))
}

export interface StartedRun {
  child: ChildProcess
  /** Everything the run printed so far. */
  output: () => string
  done: Promise<RunResult>
}

/** Start the fixture in `dir`; `done` resolves with everything a cell compares. */
export function startFixture(dir: string, opts: RunOptions = {}): StartedRun {
  for (const f of OUT_FILES) rmSync(join(dir, f), { force: true })
  const child = spawnRun(dir, opts)
  let output = ''
  child.stdout!.on('data', (d) => { output += d })
  child.stderr!.on('data', (d) => { output += d })
  return { child, output: () => output, done: collect(dir, child, opts, () => output) }
}

/** Run the fixture in `dir` once and collect everything a cell compares. */
export async function runFixture(dir: string, opts: RunOptions = {}): Promise<RunResult> {
  return startFixture(dir, opts).done
}

async function collect(dir: string, child: ChildProcess, opts: RunOptions, out: () => string): Promise<RunResult> {
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    child.kill('SIGKILL')
  }, opts.timeoutMs ?? 60_000)
  const { code, signal } = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) =>
    // 'close', not 'exit': the run's last lines are still in the pipe when it exits
    child.on('close', (c, s) => res({ code: c, signal: s })),
  )
  clearTimeout(timer)
  const output = out()
  const queue = opts.env?.DVITEST_QUEUE_DIR ?? join(dir, 'queue')
  const reportFile = join(dir, 'report.json')
  const raw = existsSync(reportFile) ? JSON.parse(readFileSync(reportFile, 'utf8')) : null
  return {
    code,
    signal,
    timedOut,
    output,
    raw,
    json: raw ? normalize(raw, dir) : null,
    globalSetup: lines(join(dir, 'out.globalsetup')).length,
    setupFiles: lines(join(dir, 'out.setupfile')).map((l) => JSON.parse(l) as SetupRecord),
    poolCalls: lines(join(dir, 'out.calls')).length,
    filePools: lines(join(dir, 'out.filepool')),
    admits: safeJsonLines(join(queue, 'admits.jsonl')),
    holds: safeJsonLines(join(queue, 'holds.jsonl')),
    intervals: lines(join(dir, 'out.iv')).map((l) => l.split(' ').map(Number) as [number, number, number]),
    heldEnv: lines(join(dir, 'out.heldenv')),
    kinds: lines(join(dir, 'out.kind')),
    globalSetupAt: lines(join(dir, 'out.gsts')).map(Number),
  }
}

function safeJsonLines(file: string): any[] {
  try {
    return jsonLines(file)
  } catch {
    return []
  }
}

/** How many test files of the queue fixture have started so far. */
export function filesStarted(dir: string): number {
  return lines(join(dir, 'out.started')).length
}

/** The most test files that ran at the same moment, from their recorded intervals. */
export function maxConcurrent(intervals: [number, number, number][]): number {
  let max = 0
  for (const [, start] of intervals) {
    max = Math.max(max, intervals.filter(([, s, e]) => s <= start && start < e).length)
  }
  return max
}

const DROP = new Set(['duration', 'startTime', 'endTime'])

/**
 * The JSON report without timings, with the temp root made `<root>` everywhere (also inside
 * failure messages), keys sorted and files sorted by name. The `snapshot` field is kept.
 */
export function normalize(report: unknown, root: string): unknown {
  const clean = (v: unknown): unknown => {
    if (typeof v === 'string') return v.split(root).join('<root>')
    if (Array.isArray(v)) return v.map(clean)
    if (v && typeof v === 'object') {
      return Object.fromEntries(
        Object.keys(v)
          .sort()
          .filter((k) => !DROP.has(k))
          .map((k) => [k, clean((v as Record<string, unknown>)[k])]),
      )
    }
    return v
  }
  const out = clean(report) as { testResults?: { name: string }[] }
  out.testResults?.sort((a, b) => a.name.localeCompare(b.name))
  return out
}

/** Distinct PIDs of the workers that ran test files. */
export function workerPids(r: RunResult): Set<number> {
  return new Set(r.setupFiles.map((s) => s.pid))
}
