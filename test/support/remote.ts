// Helpers for the remote cells that run real vitest: a fresh git repo of the basic fixture whose
// config sends runs to fake targets (local-transport.mjs), and what each run left behind.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { freshFixture, REPO, registerTemp, runFixture, startFixture, type RunOptions, type RunResult, type StartedRun } from './fixture.js'

const SUPPORT = join(REPO, 'test', 'support')
/** The harness modules are imported by a PACKAGE name (`dvt-harness/<file>`), from a copy in the
 *  tree's node_modules (ignored: never sent; the target's copy finds it above its run folder). Vite
 *  bundles the config's own imports and the module net reads them (configFileDependencies), so a
 *  harness imported by its path would be a module from outside the tree; vite leaves every package
 *  import to node (it externalizes every bare import), so the net does not see a package. A COPY,
 *  not a link: a node_modules link to a folder outside the tree that is in no node_modules folder
 *  keeps a run here (the supported shape, item (j)). */
const url = (f: string) => JSON.stringify(`dvt-harness/${f}`)
const HARNESS = ['witness.mjs', 'local-transport.mjs', 'seam.mjs']
/** Copy the harness into `dir`'s node_modules (a clone of a fixture has none: it is ignored). */
export function copyHarness(dir: string): void {
  const into = join(dir, 'node_modules', 'dvt-harness')
  mkdirSync(into, { recursive: true })
  writeFileSync(join(into, 'package.json'), JSON.stringify({ name: 'dvt-harness', type: 'module' }))
  const dist = JSON.stringify(pathToFileURL(join(REPO, 'dist', 'src', 'index.js')).href)
  const queue = JSON.stringify(pathToFileURL(join(REPO, 'dist', 'src', 'queue', 'index.js')).href)
  for (const f of HARNESS) writeFileSync(join(into, f), readFileSync(join(SUPPORT, f), 'utf8').replace(`'../../dist/src/index.js'`, dist).replace(`'../../dist/src/queue/index.js'`, queue))
}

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
  /** Source of more plugins, put after dvitest's (each followed by a comma). */
  plugins?: string
}

export const git = (dir: string, ...a: string[]): string =>
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })

export const GITIGNORE = 'queue/\ntarget-*/\ncache/\nout.*\nreport.json\n*.log\nignored/\nnode_modules/\n'

/** The fake targets' config: written into the fixture, so the target's copy has it too. */
export function writeRemoteConfig(dir: string, spec: RemoteSpec): void {
  copyHarness(dir)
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
  plugins: [witnessPlugin({ ...${JSON.stringify(spec.opts ?? {})}${spec.seam ? ', ...seam' : ''}, targets: [${names}] }), ${unredirect}${spec.plugins ?? ''}],
  test: { ...base },
})
`,
  )
}

/** A folder of the cell's own OUTSIDE this repository (in the OS temp folder), removed with the
 *  cells' temp dirs: a tree made in it (`freshRemote(spec, outsideRoot())`) has its neighbours there
 *  too (`../shared-x`, a node_modules above the top), so nothing a cell puts next to its tree is left
 *  in the repository. It holds a link to this repository's vitest, which the tree resolves from. */
export function outsideRoot(): string {
  const outer = realpathSync(mkdtempSync(join(tmpdir(), 'dvitest-cell-')))
  registerTemp(outer)
  mkdirSync(join(outer, 'node_modules'))
  symlinkSync(join(REPO, 'node_modules', 'vitest'), join(outer, 'node_modules', 'vitest'))
  return outer
}

/** A fresh git repo of the basic fixture, on `main`, with origin/main at its one commit (in
 *  `parent`, by default the repository's own temp folder). */
export function freshRemote(spec: RemoteSpec = {}, parent?: string): string {
  const dir = freshFixture({}, parent)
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
