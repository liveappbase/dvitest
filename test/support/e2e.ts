// The e2e fixture: the basic fixture as a git repo that a REAL target can run. A target gets no
// file from outside the tree, so the project installs its own packages there, from its own
// package-lock.json with a frozen install (`npm ci`), as a project that sends a run must: vitest at
// the same version as here, and dvitest from a tarball of this build (`npm pack`), kept in the
// tree. Here, node_modules links to this repo's vitest and dvitest.
import { execFileSync, spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fixtureEnv, freshFixture, normalize, REPO, tempDir } from './fixture.js'
import { git, GITIGNORE } from './remote.js'
import type { E2ETarget } from './targets.js'

const VITEST_VERSION = JSON.parse(readFileSync(join(REPO, 'node_modules', 'vitest', 'package.json'), 'utf8')).version as string
const POOL_REPORTER = join(REPO, 'test', 'support', 'pool-reporter.mjs')

let packed: string | null = null

/** A tarball of this build of dvitest, made once per test file. */
export function packDvitest(): string {
  if (packed !== null && existsSync(packed)) return packed
  const dir = tempDir()
  const name = execFileSync('npm', ['pack', '--silent', '--pack-destination', dir], { cwd: REPO, encoding: 'utf8' }).trim().split('\n').pop()!
  packed = join(dir, name)
  return packed
}

export const INSTALL = 'npm ci --prefer-offline --no-audit --no-fund --loglevel=error'

let locked: string | null = null

/** The package-lock.json npm writes for the fixture's manifest `pkg` and this build's tarball (made
 *  once per test file): a manifest that declares a dependency is sent with its lockfile. */
function packageLock(pkg: string): string {
  if (locked !== null) return locked
  const dir = tempDir()
  mkdirSync(join(dir, 'vendor'))
  cpSync(packDvitest(), join(dir, 'vendor', 'dvitest.tgz'))
  writeFileSync(join(dir, 'package.json'), pkg)
  execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--prefer-offline', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: dir, stdio: ['ignore', 'ignore', 'inherit'] })
  locked = readFileSync(join(dir, 'package-lock.json'), 'utf8')
  return locked
}

export interface E2ESpec {
  /** JSON-able options for dvitest(), besides the targets. */
  opts?: Record<string, unknown>
  /** JSON-able fields for the target, merged over the real target's own. */
  target?: Record<string, unknown>
  /** More targets, as JSON (for the health cell). */
  more?: Record<string, unknown>[]
}

export function writeE2EConfig(dir: string, t: E2ETarget, spec: E2ESpec = {}): void {
  const own = t.target as { env?: Record<string, string> }
  const extra = (spec.target ?? {}) as { env?: Record<string, string> }
  const target = { ...t.target, ...spec.target, env: { ...own.env, ...extra.env } }
  const opts = { install: INSTALL, health: { answerMs: 20_000 }, ...spec.opts, targets: [target, ...(spec.more ?? [])] }
  writeFileSync(
    join(dir, 'vitest.config.mjs'),
    `import { defineConfig } from 'vitest/config'
import { dvitest } from 'dvitest'
import { base } from './base.mjs'
export default defineConfig({ plugins: [dvitest(${JSON.stringify(opts)})], test: { ...base } })
`,
  )
}

/** A fresh e2e fixture for target `t`, committed on `main`, origin/main at that commit. */
export function freshE2E(t: E2ETarget, spec: E2ESpec = {}): string {
  const dir = freshFixture()
  mkdirSync(join(dir, 'vendor'))
  cpSync(packDvitest(), join(dir, 'vendor', 'dvitest.tgz'))
  const pkg = `${JSON.stringify({ name: 'dvitest-e2e', private: true, type: 'module', devDependencies: { vitest: VITEST_VERSION, dvitest: 'file:./vendor/dvitest.tgz' } }, null, 2)}\n`
  writeFileSync(join(dir, 'package.json'), pkg)
  writeFileSync(join(dir, 'package-lock.json'), packageLock(pkg))
  writeE2EConfig(dir, t, spec)
  writeFileSync(join(dir, '.gitignore'), GITIGNORE)
  mkdirSync(join(dir, 'node_modules'))
  symlinkSync(join(REPO, 'node_modules', 'vitest'), join(dir, 'node_modules', 'vitest'))
  symlinkSync(REPO, join(dir, 'node_modules', 'dvitest'))
  git(dir, 'init', '-q')
  // no background maintenance after a commit: it would race the cells that list .git
  git(dir, 'config', 'maintenance.auto', 'false')
  git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/main')
  git(dir, 'add', '.')
  git(dir, 'commit', '-q', '-m', 'fixture')
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
  return dir
}

export interface E2ERun {
  code: number | null
  output: string
  json: unknown
  admits: any[]
  holds: any[]
  globalSetup: number
}

const jsonl = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])

export interface E2EStarted {
  child: ReturnType<typeof spawn>
  output: () => string
  done: Promise<E2ERun>
}

/** Start the fixture's OWN vitest (so the target finds the same entry in its copy). */
export function startE2E(dir: string, args: string[] = [], env: Record<string, string> = {}, timeoutMs = 240_000): E2EStarted {
  for (const f of ['report.json', 'out.globalsetup']) rmSync(join(dir, f), { force: true })
  const argv = [
    join(dir, 'node_modules', 'vitest', 'vitest.mjs'),
    'run',
    '--root',
    dir,
    '--config',
    join(dir, 'vitest.config.mjs'),
    '--reporter=default',
    '--reporter=json',
    `--reporter=${POOL_REPORTER}`,
    `--outputFile.json=${join(dir, 'report.json')}`,
    ...args,
  ]
  const child = spawn(process.execPath, argv, {
    cwd: dir,
    env: fixtureEnv(dir, { DVITEST_TARGET: 'box', DVITEST_CACHE_DIR: join(dir, 'cache'), ...env }),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout!.on('data', (d) => {
    out += d
  })
  child.stderr!.on('data', (d) => {
    out += d
  })
  const done = new Promise<E2ERun>((resolve) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.on('close', (code) => {
      clearTimeout(timer)
      const report = join(dir, 'report.json')
      const raw = existsSync(report) ? JSON.parse(readFileSync(report, 'utf8')) : null
      const gs = join(dir, 'out.globalsetup')
      resolve({
        code,
        output: out,
        json: raw === null ? null : normalize(raw, dir),
        admits: jsonl(join(dir, 'queue', 'admits.jsonl')),
        holds: jsonl(join(dir, 'queue', 'holds.jsonl')),
        globalSetup: existsSync(gs) ? readFileSync(gs, 'utf8').split('\n').filter(Boolean).length : 0,
      })
    })
  })
  return { child, output: () => out, done }
}

export const runE2E = (dir: string, args: string[] = [], env: Record<string, string> = {}) => startE2E(dir, args, env).done
