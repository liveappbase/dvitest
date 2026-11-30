// THE ROUTE, at the start of a vitest run: the plugin's configureVitest calls this once per start,
// before vitest builds its reporters and before anything runs.
//
// 1. chooseRoute (route.ts): local, no question asked, or the targets to try.
// 2. THE POLICY, with the target in its context, BEFORE ANY TRANSPORT CALL: a refusal is journaled
//    and the run does not run (a run the policy refuses cannot leave by DVITEST_TARGET).
// 3. THE SEND CHECK (sendcheck.ts): a credential-like untracked file keeps the run here.
// 4. The remote run (run.ts). On a result: the target's root is rewritten to the local root in the
//    report, and `vitest.config.mergeReports` is set to it, so this vitest MERGES the result into
//    the project's own reporters instead of running anything: no local globalSetup, no local
//    worker, no local slot (vitest reads mergeReports after every configureVitest hook; the merge
//    end checks that it did, plugin.ts).
// 5. A result that is not whole is RED: the start fails with one line that names the target.
//
// Ctrl-C during the remote run stops it on the target, waits for that, and exits 130.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, relative } from 'node:path'
import { parseCLI, type TestSpecification } from 'vitest/node'
import type { QueueRun } from '../plugin.js'
import { queueConfig, type QueueConfig } from '../queue/config.js'
import { recordAdmit } from '../queue/record.js'
import { targetEnv } from './config.js'
import { gitInfo } from './git.js'
import { cacheDir, park, parkedUntil } from './health.js'
import { chooseRoute, type RunShape } from './route.js'
import { remoteRun } from './run.js'
import { targetCommand, targetScript } from './script.js'
import { sendCheck } from './sendcheck.js'
import { defaultGitDir, transportFor } from './transports.js'
import type { RemoteOptions, Target } from './types.js'

/** The parts of vitest this reads and sets (vitest 5.1). */
interface VitestLike {
  version: string
  config: Record<string, any> & { watch: boolean; reporters: unknown[]; root: string }
  projects?: { config: Record<string, any> }[]
  globTestSpecifications: (filters?: string[]) => Promise<TestSpecification[]>
  onClose: (fn: () => void) => void
}

const ENTRIES = new Set(['vitest.mjs', 'vitest', 'vitest.js', 'vitest.cjs', 'dvitest.js', 'dvitest'])
const COMMANDS = new Set(['run', 'watch', 'dev', 'related', 'bench', 'list', 'init', 'typecheck', 'doctor', 'status'])

/** The vitest command word of this process, or null when vitest was not started from a CLI. */
export function commandOf(argv: readonly string[], watch: boolean): string | null {
  const entry = argv[1] === undefined ? '' : basename(argv[1])
  if (!ENTRIES.has(entry)) return null
  const word = argv[2]
  if (word !== undefined && COMMANDS.has(word)) return word
  return watch ? 'watch' : 'run'
}

const isBlob = (r: unknown) => r === 'blob' || (Array.isArray(r) && r[0] === 'blob') || (typeof r === 'object' && r !== null && r.constructor?.name === 'BlobReporter')

export function runShape(vitest: VitestLike, argv: readonly string[] = process.argv): RunShape {
  const c = vitest.config
  const projects = vitest.projects ?? []
  return {
    watch: c.watch === true,
    ui: c.ui === true,
    update: c.update === true || c.update === 'all' || c.snapshotOptions?.updateSnapshot === 'all',
    coverage: c.coverage?.enabled === true,
    mergeReports: Boolean(c.mergeReports),
    standalone: c.standalone === true,
    browser: c.browser?.enabled === true || projects.some((p) => p.config.browser?.enabled === true),
    typecheck: c.typecheck?.enabled === true || projects.some((p) => p.config.typecheck?.enabled === true),
    blobReporter: c.reporters.some(isBlob),
    command: commandOf(argv, c.watch === true),
  }
}

/** Is a local slot free right now? A non-blocking try on the queue (a held slot is given back at
 *  once). A queue that is off or cannot be used counts as free: the run stays here. */
async function localSlotFree(opts: { queue?: RemoteOptions & { dir?: string } } & Record<string, any>, small: boolean): Promise<boolean> {
  let cfg: QueueConfig
  try {
    cfg = queueConfig(opts.queue ?? {}, process.env)
  } catch {
    return true
  }
  if (!cfg.enabled) return true
  try {
    const q = await import('../queue/index.js')
    const slot = q.acquireSlot(cfg.dir, { budget: cfg.budget, label: 'dvitest: is a slot free?', fast: small })
    if (slot === null) return false
    slot.release()
    return true
  } catch {
    return true
  }
}

const say = (line: string) => process.stderr.write(`${line}\n`)

/** The file filters of this process's vitest command line, or null when it cannot be read. */
export function cliFilters(argv: readonly string[]): string[] | null {
  try {
    return parseCLI(['vitest', ...argv.slice(2)], { allowUnknownOptions: true }).filter.map(String)
  } catch {
    return null
  }
}

export async function routeStart(vitest: VitestLike, opts: RemoteOptions & Record<string, any>, run: QueueRun): Promise<void> {
  const env = process.env
  const cache = cacheDir(env)
  let specs: TestSpecification[] | null = null
  // THE FILTERS come from this process's own command line, through vitest's public parser; vitest's
  // internal `_cliFilters` is only printed (and is the fallback when the line cannot be parsed)
  const internal = Array.isArray(vitest.config._cliFilters) ? (vitest.config._cliFilters as string[]) : null
  const parsed = cliFilters(process.argv)
  const filters = parsed ?? internal ?? []
  const glob = async () => (specs ??= await vitest.globTestSpecifications(filters))
  const choice = await chooseRoute(opts, runShape(vitest), {
    env,
    localTraits: [process.platform, process.arch],
    localSlotFree: async () => {
      const n = (await glob()).length
      return localSlotFree(opts, n >= 1 && n <= 10)
    },
    isParked: (name) => parkedUntil(cache, name, Date.now()) !== null,
  })
  if (choice.kind === 'local') {
    if (!choice.quiet) say(`dvitest: this run stays here — ${choice.reason}`)
    return
  }
  const t0 = Date.now()
  const first = choice.targets[0]!
  const all = await glob()
  // THE POLICY FIRST, with the target: a refusal throws, and nothing is sent
  const fields = await run.askForRemote(all, first.name)
  const g = gitInfo(process.cwd())
  if (g === null) {
    say(`dvitest: this run stays here — the folder is not in a git work tree with a commit, so there is nothing to send`)
    return
  }
  const cwdRel = relative(g.top, process.cwd())
  if (cwdRel.startsWith('..')) {
    say(`dvitest: this run stays here — it was started outside its git work tree`)
    return
  }
  // THE SEND CHECK: names and rules, never a value
  let check
  try {
    check = sendCheck(g.top)
  } catch (e) {
    say(`dvitest: this run stays here — the send check could not list the tree (${(e as Error).message.split('\n')[0]})`)
    return
  }
  if (check.findings.length > 0) {
    const list = check.findings.map((f) => `${f.file} (${f.rule})`).join(', ')
    say(`dvitest: this run stays here, not on target "${first.name}" — an untracked file that git does not ignore looks like a credential: ${list}. Ignore it in .gitignore, or move it out of the tree.`)
    return
  }
  const shown = internal ?? filters
  say(
    `dvitest: sending ${all.length} test file${all.length === 1 ? '' : 's'}${shown.length > 0 ? ` (${shown.join(' ')})` : ''} to target "${first.name}"` +
      (check.rtestignore && choice.targets.some((t) => t.transport === 'rtest') ? ' — a .rtestignore is in the tree: rtest sends less than git would' : ''),
  )
  const runId = `${Date.now()}-${process.pid}-${Math.random().toString(16).slice(2, 8)}`
  const up = cwdRel === '' ? '.' : cwdRel.split(/[\\/]/).map(() => '..').join('/')
  const command = ['node', ...targetCommand(process.argv)]
  const into = mkdtempSync(join(tmpdir(), 'dvitest-result-'))
  const ctl = new AbortController()
  const onSignal = () => ctl.abort()
  // CTRL-C WAITS FOR THE TARGET: vitest's own handlers would exit at once and leave the run going
  // on the target, so while the run is away they are set aside, and put back after it
  const saved = { SIGINT: process.rawListeners('SIGINT'), SIGTERM: process.rawListeners('SIGTERM') }
  process.removeAllListeners('SIGINT')
  process.removeAllListeners('SIGTERM')
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
  let cfg: QueueConfig | null = null
  try {
    cfg = queueConfig(opts.queue ?? {}, env)
  } catch {
    cfg = null
  }
  const history = { head: g.head, base: g.base }
  let outcome
  try {
    outcome = await remoteRun(
      {
        opts,
        targets: choice.targets,
        top: g.top,
        cwd: process.cwd(),
        run: runId,
        history,
        gitDir: (t: Target) => defaultGitDir(t, g.key),
        localVersion: vitest.version,
        into,
        script: (t: Target) =>
          targetScript({
            run: runId,
            up,
            history: t.history === false ? null : { gitDir: defaultGitDir(t, g.key), branch: g.branch, head: g.head, base: g.base },
            requires: { node: opts.requires?.node, tools: opts.requires?.tools },
            install: opts.install,
            env: targetEnv(opts, t, env),
            localTop: g.top,
            command,
          }),
      },
      {
        out: say,
        stderr: (c) => process.stderr.write(c),
        transportFor,
        isParked: (name) => parkedUntil(cache, name, Date.now()) !== null,
        park: (name, until) => park(cache, name, until),
        now: Date.now,
        signal: ctl.signal,
      },
    )
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    for (const [sig, fns] of Object.entries(saved)) for (const fn of fns) process.on(sig, fn as () => void)
  }
  const cleanup = () => rmSync(into, { recursive: true, force: true })
  switch (outcome.kind) {
    case 'local':
      cleanup()
      say(`dvitest: this run stays here — ${outcome.reason}`)
      return
    case 'stopped':
      cleanup()
      say(`dvitest: stopped — the run on target "${outcome.target}" was stopped`)
      process.exit(130)
      return
    case 'red':
      cleanup()
      if (cfg?.enabled === true) recordAdmit(cfg.dir, { budget: cfg.budget, kind: 'vitest', bypassed: false, remote: { target: outcome.target, resultMs: outcome.ms, failed: outcome.why }, fields })
      throw new Error(`dvitest: target "${outcome.target}": ${outcome.why} — the run is RED`)
    case 'merged':
      vitest.config.mergeReports = outcome.blobDir
      run.markRemote({ target: outcome.target, resultMs: Date.now() - t0, rc: outcome.rc, fields, cfg })
      vitest.onClose(cleanup)
      process.once('exit', cleanup)
  }
}
