// Helpers for the remote cells that run real vitest: a fresh git repo of the basic fixture whose
// config sends runs to fake targets (local-transport.mjs), and what each run left behind.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { freshFixture, REPO, runFixture, startFixture, type RunOptions, type RunResult, type StartedRun } from './fixture.js'

const SUPPORT = join(REPO, 'test', 'support')
const url = (f: string) => JSON.stringify(pathToFileURL(join(SUPPORT, f)).href)

export interface RemoteSpec {
  /** JSON-able options for dvitest(): route, install, env, requires, health, queue. */
  opts?: Record<string, unknown>
  /** JSON-able fields every fake target gets: traits, env, history, gitDir. */
  target?: Record<string, unknown>
  /** How many fake targets: t1, t2, ... (default 1). */
  targets?: number
  /** Add the neutral seam (annotate + policy). */
  seam?: boolean
  /** Add a plugin that undoes the redirect into the merge, as a vitest that ignored it would. */
  unredirect?: boolean
}

export const git = (dir: string, ...a: string[]): string =>
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })

export const GITIGNORE = 'queue/\ntarget-*/\ncache/\nout.*\nreport.json\n*.log\nignored/\nnode_modules/\n'

/** The fake targets' config: written into the fixture, so the target's copy has it too. */
export function writeRemoteConfig(dir: string, spec: RemoteSpec): void {
  const n = spec.targets ?? 1
  // the target's queue and cache are the cell's own: the fake target runs as this user, and must
  // never touch the user's real queue
  const own = { DVITEST_QUEUE_DIR: join(dir, 'target-queue'), DVITEST_CACHE_DIR: join(dir, 'target-cache') }
  const extra = (spec.target ?? {}) as { env?: Record<string, string> }
  const target = JSON.stringify({ gitDir: join(dir, 'target-git'), ...spec.target, env: { ...own, ...extra.env } })
  const names = Array.from({ length: n }, (_, i) => `t(${JSON.stringify(`t${i + 1}`)})`).join(', ')
  const unredirect = spec.unredirect
    ? `{ name: 'unredirect', async configureVitest({ vitest }) {
        // a vitest that ignored the redirect: undo it once dvitest set it (on the sending side)
        if (process.env.DVITEST_ROLE === 'target') return
        for (let i = 0; i < 600 && !vitest.config.mergeReports; i++) await new Promise((r) => setTimeout(r, 50))
        vitest.config.mergeReports = undefined
      } },`
    : ''
  writeFileSync(
    join(dir, 'vitest.config.mjs'),
    `import { defineConfig } from 'vitest/config'
import { base } from './base.mjs'
import { witnessPlugin } from ${url('witness.mjs')}
import { localTransport } from ${url('local-transport.mjs')}
import { seam } from ${url('seam.mjs')}
const t = (name) => ({ name, transport: localTransport(), ...${target} })
export default defineConfig({
  plugins: [witnessPlugin({ ...${JSON.stringify(spec.opts ?? {})}${spec.seam ? ', ...seam' : ''}, targets: [${names}] }), ${unredirect}],
  test: { ...base },
})
`,
  )
}

/** A fresh git repo of the basic fixture, on `main`, with origin/main at its one commit. */
export function freshRemote(spec: RemoteSpec = {}): string {
  const dir = freshFixture()
  writeRemoteConfig(dir, spec)
  writeFileSync(join(dir, '.gitignore'), GITIGNORE)
  git(dir, 'init', '-q')
  // no background maintenance after a commit: it would race the cells that list .git
  git(dir, 'config', 'maintenance.auto', 'false')
  git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/main')
  git(dir, 'add', '.')
  git(dir, 'commit', '-q', '-m', 'fixture')
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
  return dir
}

export function remoteEnv(dir: string, extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    DVITEST_TARGET: 't1',
    DVT_TRANSPORT_LOG: join(dir, 'out.transport'),
    DVT_FAKE_ROOT: join(dir, 'target-root'),
    DVITEST_CACHE_DIR: join(dir, 'target-cache'),
    ...extra,
  }
}

export interface RemoteRun extends RunResult {
  /** The fake transport's calls, one per line: `probe t1`, `run t1`. */
  calls: string[]
}

const lines = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean) : [])

export async function runRemote(dir: string, opts: RunOptions = {}): Promise<RemoteRun> {
  const r = await runFixture(dir, { ...opts, env: remoteEnv(dir, opts.env) })
  return { ...r, calls: lines(join(dir, 'out.transport')) }
}

export function startRemote(dir: string, opts: RunOptions = {}): StartedRun {
  return startFixture(dir, { ...opts, env: remoteEnv(dir, opts.env) })
}

export const transportCalls = (dir: string): string[] => lines(join(dir, 'out.transport'))
