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

function tempDir(): string {
  mkdirSync(TMP_ROOT, { recursive: true })
  const dir = realpathSync(mkdtempSync(join(TMP_ROOT, 'run-')))
  created.push(dir)
  return dir
}

const created: string[] = []

/** A fresh copy of the fixture with its own vitest.config.mjs. */
export function freshFixture(spec: ConfigSpec = {}): string {
  const dir = tempDir()
  cpSync(join(FIXTURES, 'basic'), dir, { recursive: true })
  writeConfig(dir, spec)
  return dir
}

export function writeConfig(dir: string, spec: ConfigSpec): void {
  const lines = [`import { defineConfig } from 'vitest/config'`, `import { base } from './base.mjs'`]
  let pool = ''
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
    `export default defineConfig({ test: { ...base, ...${JSON.stringify(spec.test ?? {})}, ${pool} ${projects} } })`,
  )
  writeFileSync(join(dir, 'vitest.config.mjs'), lines.join('\n') + '\n')
}

/** Remove only the temp dirs this helper created. */
export function cleanupFixtures(): void {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true })
}

export type Cli = 'vitest' | 'dvitest' | 'dvitest-witness'

export interface RunOptions {
  cli?: Cli
  args?: string[]
  env?: Record<string, string>
  timeoutMs?: number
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
}

function lines(file: string): string[] {
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []
}

export function fixtureEnv(dir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.DVITEST_CHILD
  // the outer vitest run marks its own workers; the fixture run must not inherit that
  delete env.VITEST
  delete env.VITEST_MODE
  delete env.VITEST_POOL_ID
  delete env.VITEST_WORKER_ID
  delete env.TEST
  return {
    ...env,
    NO_COLOR: '1',
    DVT_GS: join(dir, 'out.globalsetup'),
    DVT_SF: join(dir, 'out.setupfile'),
    DVT_CALLS: join(dir, 'out.calls'),
    DVT_FILEPOOL: join(dir, 'out.filepool'),
    ...extra,
  }
}

export function commandFor(cli: Cli): string {
  return cli === 'vitest' ? VITEST_BIN : cli === 'dvitest' ? DVITEST_BIN : CLI_WITNESS
}

/** The argv after `node`: the CLI, `run`, root/config/reporters, then the cell's own args. */
export function runArgs(dir: string, cli: Cli, args: string[]): string[] {
  return [
    commandFor(cli),
    'run',
    '--root', dir,
    '--config', join(dir, 'vitest.config.mjs'),
    '--reporter=default',
    '--reporter=json',
    `--reporter=${POOL_REPORTER}`,
    `--outputFile.json=${join(dir, 'report.json')}`,
    ...args,
  ]
}

export function spawnRun(dir: string, opts: RunOptions = {}, detached = false): ChildProcess {
  const cli = opts.cli ?? 'vitest'
  return spawn(process.execPath, runArgs(dir, cli, opts.args ?? []), {
    cwd: dir,
    env: fixtureEnv(dir, opts.env),
    stdio: ['ignore', 'pipe', 'pipe'],
    detached,
  })
}

/** Run the fixture in `dir` once and collect everything a cell compares. */
export async function runFixture(dir: string, opts: RunOptions = {}): Promise<RunResult> {
  for (const f of ['out.globalsetup', 'out.setupfile', 'out.calls', 'out.filepool', 'report.json']) {
    rmSync(join(dir, f), { force: true })
  }
  const child = spawnRun(dir, opts)
  let output = ''
  child.stdout!.on('data', (d) => { output += d })
  child.stderr!.on('data', (d) => { output += d })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    child.kill('SIGKILL')
  }, opts.timeoutMs ?? 60_000)
  const { code, signal } = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) =>
    child.on('exit', (c, s) => res({ code: c, signal: s })),
  )
  clearTimeout(timer)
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
  }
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
