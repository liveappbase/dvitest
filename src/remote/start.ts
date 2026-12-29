// THE ROUTE, at the start of a vitest run: the plugin's configureVitest calls this once per start,
// before vitest builds its reporters and before anything runs.
//
// 1. chooseRoute (route.ts): local, no question asked, or the targets to try.
// 2. THE POLICY, with the target in its context, BEFORE ANY TRANSPORT CALL: a refusal is journaled
//    and the run does not run (a run the policy refuses cannot leave by DVITEST_TARGET).
// 3. THE SUPPORTED SHAPE (shape.ts), one check before anything is staged, packed, probed or pushed:
//    a full clone, a tree with no filter attribute and no nested repository, every resolved spec and
//    every config file in the sent list, no package linked from outside the tree, ssh words in the
//    allowlist, no selection from this checkout, no content folder in the queue folder. Anything
//    else stays here, one line naming the first item that failed.
// 4. THE SEND CHECK (sendcheck.ts): a credential-like file that is not on the remote branch keeps
//    the run here. What goes is the staged list, and as history ONE snapshot commit of it on top
//    of the remote branch's own history.
// 5. The remote run (run.ts). On a result: the target's root is rewritten to the local root in the
//    report, and `vitest.config.mergeReports` is set to it, so this vitest MERGES the result into
//    the project's own reporters instead of running anything: no local globalSetup, no local
//    worker, no local slot (vitest reads mergeReports after every configureVitest hook; the merge
//    end checks that it did, plugin.ts).
// 6. A result that is not whole is RED: the start fails with one line that names the target.
//
// A RUN THAT NEVER RUNS HERE (neverLocal gave a reason, route.ts): every way the run would stay
// here (no target takes it, the wait's bound, the send check, a target that cannot start it) FAILS
// the start instead, with one line and no slot held (QueueRun.nowhere).
//
// A LIMITED TARGET (`maxInFlight`, a machine-file key; route.ts, run.ts): the route, the preferFiles walk and
// the wait ask a HINT, the count of this machine's live tickets for it (queue/inflight.ts), read the
// way the send reads it; the send decides (run.ts takePlace). Every reason seen goes to the run's
// `limitNotes`, with where it was seen, and the limited target the route or the wait picked is its
// `limitPick`: both are on every row the run writes (QueueRun.noteLimits).
//
// Ctrl-C during the remote run stops it on the target, waits for that, and exits 130.
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseCLI, type TestSpecification } from 'vitest/node'
import type { QueueRun } from '../plugin.js'
import type { Slot } from '../queue/lock.js'
import { DEFAULT_MAX_WAIT_MS, queueConfig, type QueueConfig } from '../queue/config.js'
import { readAdmits, recordAdmit, treeName, type LimitAt, type LimitFacts, type LimitNote, type LimitWhy } from '../queue/record.js'
import { providersNotSet, targetEnv } from './config.js'
import { gitInfo, gitRefusal } from './git.js'
import { ANSWER_MS, cacheDir, park, parkedUntil, parkKey, recordHealth, type CheckOutcome } from './health.js'
import { chooseRoute, limitOf, namedTargetError, nowhereLine, routeCanSend, WAIT_ON, type RouteChoice, type RunShape } from './route.js'
import { BROKER_SILENT, remoteRun, type Asked, type SlotRead } from './run.js'
import { LEASE_MAX_MIN, slotAnswer } from './slot.js'
import { targetCommand, targetScript } from './script.js'
import { listSend, scanOutbound, scanStaged, scanValues, stageSend, writeSent, type SendList, type SendSet } from './sendcheck.js'
import { declaredPackages, installCode, linkedPackages, linksMoved, realPath, sentLinks, supportedShape, unlockedManifests } from './shape.js'
import { filterAttrs, historyProblem } from './store.js'
import { defaultGitDir, rehearseOutbound, transportFor } from './transports.js'
import type { RemoteOptions, Target } from './types.js'

/** The parts of vitest this reads and sets (vitest 5.1). */
interface VitestLike {
  version: string
  config: Record<string, any> & { watch: boolean; reporters: unknown[]; root: string }
  projects?: { config: Record<string, any>; vite?: { config?: { configFile?: string } }; viteConfig?: { configFile?: string } }[]
  /** The root's vite server and config: their config file (vitest 5.1). */
  vite?: { config?: { configFile?: string } }
  viteConfig?: { configFile?: string }
  globTestSpecifications: (filters?: string[]) => Promise<TestSpecification[]>
  /** Public since vitest 3: forget the spec lists globbed so far. */
  clearSpecificationsCache?: (moduleId?: string) => void
  /** Internal (vitest 5.1): the specs of this run's --shard, as vitest picks them before it runs. */
  _shardSpecifications?: (specs: TestSpecification[]) => Promise<TestSpecification[]>
  onClose: (fn: () => void) => void
}

/** The test seam's name (`globalThis[AFTER_LIST]`, called between the list and the staging). */
const AFTER_LIST = Symbol.for('dvitest.test.afterList')
/** A test seam: what loads the in-flight module (`globalThis[INFLIGHT_IMPORT]`), in place of the import. */
const INFLIGHT_IMPORT = Symbol.for('dvitest.test.inflightImport')
const loadInflight = (): Promise<typeof import('../queue/inflight.js')> => (globalThis as Record<symbol, (() => Promise<typeof import('../queue/inflight.js')>) | undefined>)[INFLIGHT_IMPORT]?.() ?? import('../queue/inflight.js')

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

/** The flag of a file selection made from this checkout's state, or null (vitest 5.1 resolves
 *  `--changed[=since]` and `--sinceLastRun` into `changed`, and keeps `--last-failed` in
 *  `cliOptions`; `vitest related` is a command of its own, and stays here as one). */
export function selectionOf(c: Record<string, any>): string | null {
  if (c.changed !== undefined && c.changed !== false && c.changed !== null) return '--changed'
  if (c.cliOptions?.lastFailed === true) return '--last-failed'
  return null
}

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
    selection: selectionOf(c),
    command: commandOf(argv, c.watch === true),
  }
}

/** A non-blocking try for a local slot, held under the run's own label: the slot, `busy`, or
 *  `free` when the queue is off or cannot be used (the run stays here, and admits as it would). */
async function trySlot(opts: { queue?: RemoteOptions & { dir?: string } } & Record<string, any>, small: boolean): Promise<Slot | 'busy' | 'free'> {
  let cfg: QueueConfig
  try {
    cfg = queueConfig(opts.queue ?? {}, process.env)
  } catch {
    return 'free'
  }
  if (!cfg.enabled) return 'free'
  try {
    const q = await import('../queue/index.js')
    const slot = q.acquireSlot(cfg.dir, { budget: cfg.budget, label: `vitest ${process.argv.slice(2).join(' ')}`.trim().slice(0, 120), fast: small })
    if (slot === null) return 'busy'
    if (slot.bypassed === true) {
      slot.release()
      return 'free'
    }
    return slot
  } catch {
    return 'free'
  }
}

const REROUTE_EVERY_MS = 15_000

/** The queue's bound and heartbeat for the route's wait, and its folder (null when off). */
const waitSettings = (opts: Record<string, any>): { boundMs: number; heartbeatMs: number; dir: string | null } => {
  try {
    const cfg = queueConfig(opts.queue ?? {}, process.env)
    return { boundMs: cfg.maxWaitMs, heartbeatMs: cfg.heartbeatMs, dir: cfg.enabled ? cfg.dir : null }
  } catch {
    return { boundMs: DEFAULT_MAX_WAIT_MS, heartbeatMs: 30_000, dir: null }
  }
}

/** THE RUN'S ID, `<epoch ms>-<6 hex>` (20 characters): in the run's folder and TMPDIR on a target, so
 *  it is short (a Unix socket under TMPDIR must fit). The leading number stays epoch MILLISECONDS: every
 *  janitor and ref sweep, an older release's too, ages a run by it. 24 random bits make two runs of one
 *  millisecond differ; a run folder that is there already is not ready (transports.ts). */
export const runId = (nowMs: number): string => `${nowMs}-${randomBytes(3).toString('hex')}`

/** The wait's sleep: ends early on an abort, never rejects. */
export const abortableSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise<void>((resolve) => {
    const onAbort = () => (clearTimeout(timer), resolve())
    const timer = setTimeout(() => (signal.removeEventListener('abort', onAbort), resolve()), ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })

type Take = () => Promise<Slot | 'busy' | 'free'>

/** Test seams of routeStart. */
export interface RouteSeams {
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  /** Around each try for a local slot in the wait. */
  take?: (real: Take) => ReturnType<Take>
  /** The wait's clock (and the park list's). */
  now?: () => number
  /** How long the short lock of a limit is waited for at the send (ms); default 2 s. */
  limitLockMs?: number
}

type Waited =
  | { kind: 'slot'; slot: Slot; waitedMs: number }
  | { kind: 'remote'; targets: Target[] }
  | { kind: 'bound' }
  | { kind: 'unusable' }
  | { kind: 'stopped' }
  | { kind: 'closed' }
  /** Every target the wait had was refused by the policy: `target` is the last one. */
  | { kind: 'refused'; target: string; reason: string }

/** THE WAIT OF A RUN THAT FITS A TARGET THAT IS PARKED, in the route (a route takes effect only
 *  before vitest starts the run): a local slot, held for the run; else a fitted target that is no
 *  longer parked; else a sleep. Past `boundMs` it ends with no slot, and the queue's own bound
 *  (admit.ts, counted from `since`) takes the overflow slot. Ctrl-C and the start's close end it,
 *  holding nothing. THE WAIT IS VISIBLE as the queue's is: an entry `dvitest status` lists while it
 *  waits, and a line every `heartbeatMs`. A run that needs what this machine lacks (`local` false)
 *  never takes a local slot here: only a target, or the bound. */
async function waitForSlotOrTarget(o: {
  fit: Target[]
  local: boolean
  isParked: (name: string) => boolean
  take: Take
  everyMs: number
  since: number
  boundMs: number
  heartbeatMs: number
  closed: AbortSignal
  sleep: (ms: number, signal: AbortSignal) => Promise<void>
  enter: () => Promise<{ leave: () => void } | null>
  say: (line: string) => void
  /** The line that says the wait began. */
  first: string
  now: () => number
  /** A slot target's broker state, asked again at each re-check, at most `ms` and until `signal`:
   *  why it is busy, or null. Asked only of a target whose policy answered in this round's read. */
  admit?: (t: Target, signal: AbortSignal, ms: number) => Promise<string | null>
  /** THE POLICY for a target, at most `ms` and until `signal`: its refusal, null when it permits, or
   *  undefined when it did not answer in time. ONE READ A ROUND: a target whose policy has not
   *  answered is busy for the round (nothing asked of it), a refused one LEAVES the wait; with none
   *  left the wait ends. */
  refuse?: (t: Target, signal: AbortSignal, ms: number) => Promise<string | null | undefined>
  /** A limited target's in-flight hint: true when it is full for this run (left out of the round). */
  full?: (t: Target) => boolean
}): Promise<Waited> {
  const ctl = new AbortController()
  const onSignal = () => ctl.abort()
  const onClose = () => ctl.abort()
  o.closed.addEventListener('abort', onClose, { once: true })
  // a start closed before this listener was added
  if (o.closed.aborted) ctl.abort()
  const saved = { SIGINT: process.rawListeners('SIGINT'), SIGTERM: process.rawListeners('SIGTERM') }
  process.removeAllListeners('SIGINT')
  process.removeAllListeners('SIGTERM')
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
  const ended = () => (o.closed.aborted ? { kind: 'closed' as const } : { kind: 'stopped' as const })
  let ticket: { leave: () => void } | null = null
  let lastBeat = o.since
  let nextCheck = o.since
  const deadline = o.since + o.boundMs
  // the targets the wait waits for: one the policy refuses leaves it
  let fit = [...o.fit]
  try {
    if (ctl.signal.aborted) return ended()
    o.say(o.first)
    lastBeat = o.now()
    ticket = await o.enter()
    for (;;) {
      if (ctl.signal.aborted) return ended()
      // THE BOUND FIRST, on every round: a late wake past it never sends
      if (o.now() >= deadline) return { kind: 'bound' }
      // A RE-CHECK only at its tick: a heartbeat wake prints and probes nothing
      if (o.now() >= nextCheck) {
        const round = o.now()
        // the local slot, at the round's start and again at its end: one that frees is taken within
        // one interval, however long the targets' reads took
        const local = async (): Promise<Waited | null> => {
          const got = o.local ? await o.take() : 'busy'
          // a close during the probe, whatever it answered
          if (ctl.signal.aborted) {
            if (got !== 'busy' && got !== 'free') got.release()
            return ended()
          }
          if (got === 'free') return { kind: 'unusable' }
          if (got !== 'busy') return { kind: 'slot', slot: got, waitedMs: o.now() - o.since }
          return null
        }
        const first = await local()
        if (first !== null) return first
        if (o.now() >= deadline) return { kind: 'bound' }
        // THE ROUND'S READS END WITHIN ONE INTERVAL (and the wait's bound, and a close): the targets in
        // order, as the route walks them (each one's policy, then a slot target's broker state; slot
        // targets next to each other together), to the first that takes the run; a silent broker or
        // a hung policy is cut there
        const until = Math.min(deadline, round + o.everyMs)
        const left = () => Math.max(1, until - o.now())
        const refused = new Map<string, string>()
        let read = false
        const slotted = (t: Target) => t.slot !== undefined && o.admit !== undefined
        const takes = async (t: Target): Promise<boolean> => {
          if (o.isParked(t.name)) return false
          const no = o.refuse === undefined ? null : await o.refuse(t, ctl.signal, left())
          // a policy that has not answered: nothing is asked of the target this round
          if (no === undefined) return false
          if (no !== null) return (refused.set(t.name, no), false)
          if (ctl.signal.aborted) return false
          // A LIMITED TARGET at its limit is busy for the round (a slot one needs both)
          if (o.full?.(t) === true) return false
          if (!slotted(t)) return true
          // a slot target's broker is asked: that read takes time, whatever the clock says
          read = true
          return (await o.admit!(t, ctl.signal, left())) === null
        }
        let pool: Target[] = []
        for (let k = 0; k < fit.length && !ctl.signal.aborted; ) {
          let j = k + 1
          if (slotted(fit[k]!)) while (j < fit.length && slotted(fit[j]!)) j++
          const ok = await Promise.all(fit.slice(k, j).map(takes))
          const i = ok.indexOf(true)
          if (i >= 0) {
            // the taker, then the later targets (asked when the ones before them fail before the start)
            pool = [fit[k + i]!, ...fit.slice(k + i + 1).filter((t) => !o.isParked(t.name) && !refused.has(t.name) && o.full?.(t) !== true)]
            break
          }
          k = j
        }
        // a close, or the bound, while a slot broker was asked
        if (ctl.signal.aborted) return ended()
        // A REFUSED TARGET LEAVES THE WAIT; with none left the run is refused at once
        if (refused.size > 0) {
          const last = fit.filter((t) => refused.has(t.name)).pop()!
          fit = fit.filter((t) => !refused.has(t.name))
          if (fit.length === 0) return { kind: 'refused', target: last.name, reason: refused.get(last.name)! }
        }
        // the local slot again at the round's end, within the bound, when time passed or a broker was asked
        // (whatever the clock did meanwhile): one that freed during the reads wins over a target
        if (o.local && (read || o.now() > round) && o.now() < deadline) {
          const last = await local()
          if (last !== null) return last
        }
        if (pool.length > 0 && o.now() >= deadline) return { kind: 'bound' }
        if (pool.length > 0) return { kind: 'remote', targets: pool }
        // ONE INTERVAL BETWEEN TWO ROUNDS, from this one's end: a silent broker is never asked back to back
        nextCheck = o.now() + o.everyMs
      }
      const now = o.now()
      if (now - lastBeat >= o.heartbeatMs) {
        o.say(`dvitest: still waiting — for ${o.local ? 'a local slot or a target' : 'a target'}, waited ${Math.round((now - o.since) / 1000)}s`)
        lastBeat = now
      }
      await o.sleep(Math.max(1, Math.min(nextCheck, deadline, lastBeat + o.heartbeatMs) - now), ctl.signal)
    }
  } finally {
    ticket?.leave()
    o.closed.removeEventListener('abort', onClose)
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    for (const [sig, fns] of Object.entries(saved)) for (const fn of fns) process.on(sig, fn as () => void)
  }
}

/** The projects whose resolved allowOnly is not the root's: the target gets the root's value on its
 *  command line, and vitest gives it to every project there (vitest 5.1: allowOnly is one of the
 *  options a CLI value sets in every project). */
export function ownAllowOnly(vitest: Pick<VitestLike, 'config' | 'projects'>): string[] {
  const root = vitest.config.allowOnly === true
  return (vitest.projects ?? []).filter((p) => (p.config.allowOnly === true) !== root).map((p) => String(p.config.name ?? '') || '(unnamed)')
}

/** Every config file vitest resolved: the root's, each project's (an inline project's `extends`
 *  file is its server's), and each container's (vitest 5.1 keeps them in `_containerConfigFiles`). */
export function configFiles(vitest: Pick<VitestLike, 'config' | 'projects' | 'vite' | 'viteConfig'>): string[] {
  const out = [vitest.vite?.config?.configFile, vitest.viteConfig?.configFile]
  for (const p of vitest.projects ?? []) out.push(p.vite?.config?.configFile, p.viteConfig?.configFile)
  const containers: unknown = vitest.config._containerConfigFiles
  if (Array.isArray(containers)) out.push(...containers)
  return [...new Set(out.filter((f): f is string => typeof f === 'string' && f !== ''))]
}

/** dvitest's own package folder (a real path): a link to it in node_modules is not a linked
 *  package of the project (shape.ts (j)). */
function ownPackage(): string {
  let d = dirname(fileURLToPath(import.meta.url))
  while (!existsSync(join(d, 'package.json'))) {
    const up = dirname(d)
    if (up === d) break
    d = up
  }
  return realPath(d)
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

/** A folder for the staged list: one per checkout and per run at once, at the SAME path from run
 *  to run (so a transport that keeps a mirror per folder, as rtest does, keeps one mirror per
 *  slot, not one per run). Held with a kernel lock for the run, and emptied when it ends.
 *  PRIVATE: every folder of it is 0700, whatever the umask, so a copy of a file from a private
 *  checkout is not readable by other users while it is staged (one an older dvitest made is
 *  closed here). */
async function openStage(cache: string, top: string, key: string): Promise<{ dir: string; close: () => void }> {
  const stage = join(cache, 'stage')
  const root = join(stage, `${key}-${createHash('sha256').update(top).digest('hex').slice(0, 8)}`)
  mkdirSync(root, { recursive: true, mode: 0o700 })
  chmodSync(stage, 0o700)
  chmodSync(root, 0o700)
  try {
    const { tryKernelLock } = await import('../queue/kernel-lock.js')
    for (let i = 0; i < 32; i++) {
      const lock = tryKernelLock(join(root, `${i}.lock`), { create: true })
      if (lock.kind === 'contended') continue
      if (lock.kind !== 'held') break
      const slot = join(root, String(i))
      // a run killed with its lock held left its tree: the lock is free again, the tree goes
      rmSync(slot, { recursive: true, force: true })
      const dir = join(slot, basename(top))
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      return {
        dir,
        close: () => {
          rmSync(slot, { recursive: true, force: true })
          lock.release()
        },
      }
    }
  } catch {
    /* no lock: a folder of its own */
  }
  const slot = mkdtempSync(join(root, 'run-'))
  const dir = join(slot, basename(top))
  mkdirSync(dir, { mode: 0o700 })
  return { dir, close: () => rmSync(slot, { recursive: true, force: true }) }
}

/** THE CLAIM OF A PREFERRED TARGET (preferFiles): a kernel lock per target in the queue folder,
 *  `remote/prefer.<target>.lock`, taken at the route decision and held through the attempt, so two
 *  runs that start at once never both take a quiet target. A target is claimed only when its lock
 *  is free AND, read after it is taken, this machine has no run in flight there (a run sent another
 *  way). No queue folder, a lock module that cannot load, or an in-flight file that cannot be read:
 *  never claimed. */
async function preferClaims(dir: string | null): Promise<{ claim: (name: string) => boolean; keep: (name: string) => void; release: () => void }> {
  const none = { claim: () => false, keep: () => {}, release: () => {} }
  if (dir === null) return none
  let inflight: typeof import('../queue/inflight.js')
  let lock: typeof import('../queue/kernel-lock.js')
  try {
    inflight = await import('../queue/inflight.js')
    lock = await import('../queue/kernel-lock.js')
  } catch {
    return none
  }
  const held = new Map<string, { release: () => void }>()
  return {
    claim: (name) => {
      const l = lock.tryKernelLock(join(dir, inflight.REMOTE_DIR, `prefer.${encodeURIComponent(name)}.lock`), { create: true, mode: 0o600 })
      if (l.kind !== 'held') return false
      const f = inflight.listInFlight(dir)
      if (f.unreadable > 0 || f.runs.some((r) => r.target === name)) {
        l.release()
        return false
      }
      held.set(name, l)
      return true
    },
    // THE ATTEMPT MOVED ON to `name`: a claim on another target goes back at once
    keep: (name) => {
      for (const [n, l] of held) {
        if (n === name) continue
        held.delete(n)
        l.release()
      }
    },
    release: () => {
      for (const l of held.values()) l.release()
      held.clear()
    },
  }
}

/** `p`'s value, or null when `signal` aborts first, `ms` passes first, or it rejects. */
function within<T>(p: Promise<T>, signal: AbortSignal, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(null)
    const done = (v: T | null) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      resolve(v)
    }
    const onAbort = () => done(null)
    const timer = setTimeout(() => done(null), Math.max(0, ms))
    signal.addEventListener('abort', onAbort, { once: true })
    p.then(done, () => done(null))
  })
}

/** A slot target's broker state, through its transport (`slotState`), bounded by `answerMs`: why
 *  the target is busy for this run, or null when it may be claimed. A target with no slot: null. */
async function askSlot(t: Target, answerMs: number, outer?: AbortSignal, o: { note?: (c: CheckOutcome) => void; cut?: boolean } = {}): Promise<string | null> {
  return (await readSlot(t, answerMs, outer, o))?.why ?? null
}

/** The same read, with what it found (run.ts SlotRead): the attempt counts only a busy broker as a
 *  full target. */
async function readSlot(t: Target, answerMs: number, outer?: AbortSignal, o: { note?: (c: CheckOutcome) => void; cut?: boolean } = {}): Promise<SlotRead | null> {
  if (t.slot === undefined) return null
  // EVERY READ reports its outcome for the target's health (health.ts healthOf); `cut`: the bound
  // is the caller's own (the wait's interval), so a read that reaches it was stopped by us
  const note = (answer: Extract<CheckOutcome, { kind: 'broker-read' }>['answer']) => o.note?.({ kind: 'broker-read', answer })
  const tr = transportFor(t)
  if (tr.slotState === undefined) {
    note('cannot-ask')
    return { state: 'cannot-ask', why: `its transport (${tr.name}) cannot ask a slot broker` }
  }
  let timedOut = false
  const ctl = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const onAbort = () => ctl.abort()
  outer?.addEventListener('abort', onAbort, { once: true })
  try {
    const line = await Promise.race([
      tr.slotState(t, { socket: t.slot.socket, answerMs, signal: ctl.signal }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => ((timedOut = true), reject(new Error(`no answer in ${Math.round(answerMs / 1000)} s`))), answerMs)
        // a close ends the ask at once
        if (outer?.aborted) reject(new Error('stopped'))
        ctl.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true })
      }),
    ])
    const a = slotAnswer(line)
    note(a.state)
    return a.state === 'free' ? null : a
  } catch (e) {
    // stopped by us (a close, a Ctrl-C, the wait's own interval), or no answer from the broker
    const stopped = outer?.aborted === true || (timedOut && o.cut === true)
    note(stopped ? 'stopped' : 'silent')
    return { state: stopped ? 'stopped' : 'silent', why: `${BROKER_SILENT} (${e instanceof Error ? e.message.split('\n')[0] : String(e)})` }
  } finally {
    clearTimeout(timer)
    outer?.removeEventListener('abort', onAbort)
    ctl.abort()
  }
}

/** A target's setup in seconds: the median of the targetWaitS of its runs in the journal (the last 14
 *  days), or null when it has none (or the queue is off). */
function setupOf(dir: string | null, name: string, nowMs: number): number | null {
  if (dir === null) return null
  let waits: number[]
  try {
    waits = readAdmits(dir, nowMs - 14 * 86_400_000)
      .filter((r) => r.remote === name && typeof r.targetWaitS === 'number')
      .map((r) => r.targetWaitS!)
      .sort((a, b) => a - b)
  } catch {
    return null
  }
  if (waits.length === 0) return null
  const mid = Math.floor(waits.length / 2)
  return waits.length % 2 === 1 ? waits[mid]! : (waits[mid - 1]! + waits[mid]!) / 2
}

/** What a start saw of its limited targets: each distinct reason one was full, and where, and the
 *  limited target the route or the wait picked. */
class LimitLog {
  private readonly notes = new Map<string, LimitNote>()
  /** The targets whose unreadable ticket the run has named: ONE line a target, whatever phase saw it. */
  private readonly named = new Set<string>()
  /** The folder of the tickets that cannot be read is named ONCE a run, for every target. */
  private folderSaid = false
  pick: string | null = null
  constructor(private readonly say: (line: string) => void) {}
  /** `said`: the caller's own line named the unreadable ticket (kept as a note, no second line);
   *  `folder`: what cannot be read is the folder of the tickets, not one of them. */
  /** For a folder note: whether the run had named the folder before (the caller says less then). */
  note(target: string, why: LimitWhy, at: LimitAt, said = false, folder = false): boolean {
    const key = `${target}\0${why}\0${at}`
    if (!this.notes.has(key)) this.notes.set(key, { target, why, at })
    if (why !== 'unreadable') return false
    if (folder) {
      const before = this.folderSaid
      if (!said && !before) this.say("dvitest: the folder of this machine's in-flight files cannot be read, so every target with a limit counts as full")
      this.folderSaid = true
      return before
    }
    if (!this.named.has(target)) {
      this.named.add(target)
      if (!said) this.say(`dvitest: target "${target}": an in-flight file of this machine cannot be read, and counts as a run in flight there (\`dvitest status\` names it)`)
    }
    return false
  }
  facts(): LimitFacts | undefined {
    if (this.pick === null && this.notes.size === 0) return undefined
    return { ...(this.pick === null ? {} : { limitPick: this.pick }), ...(this.notes.size === 0 ? {} : { limitNotes: [...this.notes.values()] }) }
  }
}

/** THE HINT of the route and the wait for a limited target (auto route only): why it is full for
 *  this run, or null. It reads the live tickets as the send counts them (inflight.ts countInFlight).
 *  (No queue folder, or a module that cannot load, never reaches it: routeOnce leaves such targets
 *  out of the run.) */
function limitHint(opts: RemoteOptions, dir: string | null, mod: typeof import('../queue/inflight.js') | null, log: LimitLog): (t: Target, at: LimitAt) => string | null {
  return (t, at) => {
    const max = limitOf(opts, t.name)
    if (max === undefined) return null
    if (dir === null || mod === null) {
      log.note(t.name, 'no-ticket', at)
      return dir === null ? 'its runs cannot be counted: the queue is off' : 'its runs cannot be counted: the lock module cannot be loaded'
    }
    const c = mod.countInFlight(dir, t.name)
    if (c === null) {
      log.note(t.name, 'unreadable', at, false, true)
      return 'the in-flight files of this machine cannot be read'
    }
    if (c.unreadable > 0) log.note(t.name, 'unreadable', at)
    if (c.live < max) return null
    log.note(t.name, c.live - c.unreadable >= max ? 'full' : 'unreadable', at)
    return `${c.live} of ${max} runs of this machine in flight`
  }
}

export async function routeStart(vitest: VitestLike, opts: RemoteOptions & Record<string, any>, run: QueueRun, seams: RouteSeams = {}): Promise<void> {
  const end: End = { never: null, why: null, release: () => {}, specs: async () => [] }
  try {
    if ((await routeOnce(vitest, opts, run, seams, end)) === 'here' && end.never !== null) {
      await run.nowhere(nowhereLine(end.never, end.why ?? 'it would run here'), `neverLocal: ${end.never}`, await end.specs())
    }
  } finally {
    end.release()
  }
}

/** What routeOnce leaves for its caller: neverLocal's reason, why the run would stay here, the
 *  claim to give back when the start's route ends, and the run's specs. */
interface End {
  never: string | null
  why: string | null
  release: () => void
  specs: () => Promise<TestSpecification[]>
}

/** The route of one start: 'here' when the run is to run on this machine, 'gone' when it does not
 *  (sent, stopped, closed). */
async function routeOnce(vitest: VitestLike, opts: RemoteOptions & Record<string, any>, run: QueueRun, seams: RouteSeams, end: End): Promise<'here' | 'gone'> {
  const env = process.env
  /** A stay: its line (not for a run that never runs here: its start fails instead) and its why. */
  const here = (why: string, target?: string): 'here' => {
    end.why = why
    if (end.never === null) say(`dvitest: this run stays here${target === undefined ? '' : `, not on target "${target}"`} — ${why}`)
    return 'here'
  }
  const cache = cacheDir(env)
  // a target is parked by its destination, not its name (health.ts)
  const keyOf = (name: string) => {
    const t = (opts.targets ?? []).find((x) => x.name === name)
    return t === undefined ? name : parkKey(t)
  }
  const now = seams.now ?? Date.now
  const isParked = (name: string) => parkedUntil(cache, keyOf(name), now()) !== null
  // THE TARGET'S HEALTH: every check's outcome, through the one classifier (health.ts)
  const healthNote = (name: string) => (o: CheckOutcome) => recordHealth(cache, keyOf(name), o, Date.now())
  let specs: TestSpecification[] | null = null
  // THE FILTERS come from this process's own command line, through vitest's public parser; vitest's
  // internal `_cliFilters` is only printed (and is the fallback when the line cannot be parsed)
  const internal = Array.isArray(vitest.config._cliFilters) ? (vitest.config._cliFilters as string[]) : null
  const parsed = cliFilters(process.argv)
  const filters = parsed ?? internal ?? []
  const glob = async () => {
    if (specs === null) {
      specs = await vitest.globTestSpecifications(filters)
      // vitest keeps the list it globbed; a later plugin's configureVitest may still change what a
      // project includes, so the list is not kept: a run that stays here globs again
      vitest.clearSpecificationsCache?.()
    }
    return specs
  }
  const shape = runShape(vitest)
  const small = async () => {
    const n = (await glob()).length
    return n >= 1 && n <= 10
  }
  // THE PROBED SLOT IS KEPT for a run that stays because it is free: given back, it could be gone
  // by the time the run asks the queue for one
  let probed: Slot | null = null
  const w = waitSettings(opts)
  // THE LIMITS: the hint of the route and the wait, and what the run saw, on each of its rows
  const auto = (opts.route ?? 'manual') === 'auto'
  const limits = new LimitLog(say)
  run.noteLimits(() => limits.facts())
  // only a run its route can send counts a limit (DVITEST_LOCAL, route 'local', a nested run or a
  // run on a target leaves no target out and notes nothing)
  let limited = routeCanSend(opts, env, shape) && (opts.targets ?? []).some((t) => limitOf(opts, t.name) !== undefined)
  const flightMod = limited ? await loadInflight().catch(() => null) : null
  // A LIMITED TARGET THAT CANNOT BE COUNTED AT ALL (the queue off, the lock module not loaded) is left
  // out of the run at once: no route, wait or send would ever count it (said below, when it matters)
  let dropped: string | null = null
  // the route's env: a DVITEST_TARGET that names a target left out below is still a configured name
  // (the auto route reads it for nothing else), so it is checked against every target first
  let routeEnv: Record<string, string | undefined> = env
  if (limited && (w.dir === null || flightMod === null)) {
    // a DVITEST_TARGET that names no configured target fails first, as it does with nothing left out
    const unknown = namedTargetError(opts, env)
    if (unknown !== null) throw new Error(unknown)
    const out = (opts.targets ?? []).filter((t) => limitOf(opts, t.name) !== undefined)
    const why = w.dir === null ? 'the queue is off' : 'the lock module cannot be loaded'
    for (const t of out) limits.note(t.name, 'no-ticket', 'route')
    const names = out.map((t) => `"${t.name}"`).join(', ')
    dropped = `dvitest: ${out.length === 1 ? 'target' : 'targets'} ${names} ${out.length === 1 ? 'is' : 'are'} left out — ${out.length === 1 ? 'its' : 'their'} runs cannot be counted (${why}), and ${out.length === 1 ? 'it has' : 'they have'} a limit`
    const named = env.DVITEST_TARGET ?? ''
    if (named !== '' && out.some((t) => t.name === named)) routeEnv = { ...env, DVITEST_TARGET: undefined }
    opts = { ...opts, targets: (opts.targets ?? []).filter((t) => limitOf(opts, t.name) === undefined) }
    limited = false
  }
  const hint = limited ? limitHint(opts, w.dir, flightMod, limits) : null
  // THE CLAIM OF A PREFERRED TARGET, only for a project with one
  const claims = (opts.targets ?? []).some((t) => t.preferFiles !== undefined) ? await preferClaims(w.dir) : null
  end.release = () => claims?.release()
  end.specs = glob
  // A SLOT TARGET'S STATE (slot.ts): asked once per target for the route's decision, again at each
  // re-check of the wait
  const answerMs = opts.health?.answerMs ?? ANSWER_MS
  // THE POLICY, ONE DECISION PER TARGET for this selection: the route and the wait walk the targets
  // in order and ask it before anything is asked of a target (a refused one is left out), up to the
  // first that takes the run; remoteRun takes the same answers, and asks a later target only when
  // the ones before it fail before the start. A selection that changed in the wait keeps the run
  // here, so the answers stay its own
  const policyOf = new Map<string, Promise<Asked>>()
  const policy = (t: Target): Promise<Asked> => {
    let p = policyOf.get(t.name)
    if (p === undefined) policyOf.set(t.name, (p = glob().then((all) => run.askForRemote(all, t.name))))
    return p
  }
  // A RUN THAT CANNOT LEAVE (no file, or a selection the send check refuses) does not wait for a
  // target, and nothing is asked for it: not the policy, not a target's state
  const mayLeave = async () => (await glob()).length > 0 && shape.selection == null && shape.command !== 'related'
  const asked = new Map<string, Promise<string | null>>()
  const admitOnce = (t: Target) => {
    let p = asked.get(t.name)
    if (p === undefined) asked.set(t.name, (p = askSlot(t, answerMs, undefined, { note: healthNote(t.name) })))
    return p
  }
  // THE BOUND OF A WAIT AGAIN, for a run sent at once: from the route's decision
  const routedAt = now()
  let choice: RouteChoice
  try {
    choice = await chooseRoute(opts, shape, {
      env: routeEnv,
      localTraits: [process.platform, process.arch],
      localSlotFree: async () => {
        const got = await trySlot(opts, await small())
        if (got === 'busy') return false
        if (got !== 'free') probed = got
        return true
      },
      isParked,
      claim: (name) => claims?.claim(name) ?? false,
      files: async () => (await glob()).map((s) => s.moduleId),
      refuse: async (t) => ((await mayLeave()) ? ((await policy(t)).refuse ?? null) : null),
      admit: async (t) => ((await mayLeave()) ? admitOnce(t) : null),
      setupS: (name) => setupOf(w.dir, name, now()),
      say,
      ...(hint === null ? {} : { full: (t: Target) => hint(t, 'route') }),
    })
  } catch (e) {
    ;(probed as Slot | null)?.release()
    throw e
  }
  // EVERY TARGET THE RUN WOULD GO TO REFUSES IT: the run is refused, with that answer's fields
  if (choice.kind === 'refused') {
    ;(probed as Slot | null)?.release()
    const a = await policy({ name: choice.target } as Target)
    return run.refuseRemote(a.refuse ?? choice.reason, a.fields)
  }
  end.never = choice.never ?? null
  if (choice.kind === 'local' && choice.note !== undefined) say(choice.note)
  // the line of the targets left out, when the route did not keep the run here at once
  // (and always when it left no target: then the drop decided where the run goes)
  if (dropped !== null && (!(choice.kind === 'local' && choice.quiet) || (opts.targets ?? []).length === 0)) say(dropped)
  const p = probed as Slot | null
  const keep = choice.kind === 'local' && choice.stay === 'local slot free' ? p : null
  if (p !== null && keep === null) p.release()
  /** THE SEND CHECK'S FIRST PART, before anything is staged: null (after its stay line) when it
   *  keeps the run here, else what the send needs. */
  const presend = async (targets: Target[], all: TestSpecification[]) => {
    const first = targets[0]!
    const g = gitInfo(process.cwd())
    if (g === null) {
      here(gitRefusal(process.cwd()) ?? 'the folder is not in a git work tree with a commit, so there is nothing to send')
      return null
    }
    const cwdRel = relative(g.top, process.cwd())
    if (cwdRel.startsWith('..')) {
      here('it was started outside its git work tree')
      return null
    }
    const stayHere = (why: string, journal: string) => {
      here(why, first.name)
      run.keepHere(journal)
    }
    // THE VALUES of the allowed variables go through the same content scan as the files
    const envOf = new Map(targets.map((t) => [t.name, targetEnv(opts, t, env)]))
    const values = scanValues([...envOf.values()].flat())
    if (values.length > 0) {
      const list = values.map((v) => `${v.name} (${v.rule})`).join(', ')
      stayHere(`a variable's value looks like a credential: ${list}. Remove the name from env, or run here.`, `env: ${list}`)
      return null
    }
    // THE SUPPORTED SHAPE (shape.ts): one check, before anything is staged, packed, probed or pushed
    const history = historyProblem(g.top)
    let list: SendList
    try {
      list = listSend(g.top, g.base?.sha ?? null)
    } catch (e) {
      here(`the send check could not list the tree (${(e as Error).message.split('\n')[0]})`)
      return null
    }
    let attrs: [string, string][] = []
    try {
      if (history === null && list.nested.length === 0) attrs = [...filterAttrs(g.top, g.top, list.files)]
    } catch (e) {
      here(`the send check could not read the filter attributes (${(e as Error).message.split('\n')[0]})`)
      return null
    }
    let cfg: QueueConfig | null = null
    try {
      cfg = queueConfig(opts.queue ?? {}, env)
    } catch {
      cfg = null
    }
    // THE LINKS the shape check reads, read once: the staged copy is compared with them
    const links = sentLinks(g.top, list.files)
    const failed = supportedShape({
      history,
      nested: list.nested,
      filters: attrs,
      top: realPath(g.top),
      specs: all.map((s) => s.moduleId),
      ownAllowOnly: ownAllowOnly(vitest),
      sent: list.files,
      links,
      configs: configFiles(vitest),
      packages: linkedPackages(realPath(g.top), list.files, [ownPackage()]),
      declared: declaredPackages(realPath(g.top), list.files),
      code: installCode(realPath(g.top), list.files),
      unlocked: unlockedManifests(realPath(g.top), list.files),
      ssh: targets.map((t) => [t.name, t.ssh] as const),
      selection: shape.selection ?? (shape.command === 'related' ? '`vitest related`' : null),
      folders: { content: [join(cache, 'stage'), join(cache, 'history'), join(cache, 'known'), tmpdir()].map(realPath), queue: cfg?.enabled === true ? realPath(cfg.dir) : null },
    })
    if (failed !== null) {
      here(failed.line)
      run.keepHere(failed.journal)
      return null
    }
    // THE RUN'S OWN FOLDER on the target (the list of what was sent, the result): a sent file there
    // would be written over, and the tree check does not compare it
    const own = list.files.filter((f) => f === '.dvitest-run' || f.startsWith('.dvitest-run/'))
    if (own.length > 0) {
      const named = own.slice(0, 3).join(', ') + (own.length > 3 ? ` and ${own.length - 3} more` : '')
      stayHere(`a sent file is in \`.dvitest-run/\`, the folder the run uses on the target: ${named}. Move it, or run here.`, `run folder: ${named}`)
      return null
    }
    // THE FILES THE TARGET MUST RUN: the resolved specs, after --shard as vitest applies it before a run
    let ran: TestSpecification[] = all
    if (vitest.config.shard) {
      try {
        if (typeof vitest._shardSpecifications !== 'function') throw new Error('this vitest does not say which files a shard picks')
        ran = await vitest._shardSpecifications(all)
      } catch (e) {
        here(`the files of its --shard could not be known here (${(e as Error).message.split('\n')[0]})`)
        return null
      }
    }
    const expected = ran.map((s) => ({ project: s.project.name, file: s.moduleId }))
    return { first, g, cwdRel, stayHere, envOf, list, links, cfg, expected }
  }
  let routeWaitMs = 0
  // THE WAIT'S BOUND counts from its first start (a run that waits again keeps it), or, for a run
  // that was sent at once and found every target full at the send, from the route's decision
  let boundFrom: number | null = null
  // what a run that was sent would wait for if every target is full at the send
  let waitOn = choice.kind === 'remote' ? (WAIT_ON.get(choice) ?? null) : null
  // A RUN THAT WAITS AGAIN: the targets its send check passed (the wait's first check runs on them
  // alone, so a parked or refused backup cannot keep it here), and every target the policy refused
  // in a wait round or at a send (never in a later wait or its waiter file; the send checks the
  // target the wait picks, as ever)
  let recheck: Target[] | null = null
  const refusedSeen = new Set<string>()
  // the slot targets the last send found out of capacity (run.ts slotFull), for the wait's line
  const slotFullAtSend = new Set<string>()
  // whether a run whose every target is full at the send waits again: its bound is not spent
  const mayWaitAgain = () => waitOn !== null && w.dir !== null && now() - (boundFrom ?? routedAt) < w.boundMs
  let again = false
  for (;;) {
    // a queue that is off has no wait to show and no bound: the run stays here, as before
    if (choice.kind === 'local' && choice.stay === 'no healthy target' && choice.fit !== undefined && w.dir !== null && (await mayLeave())) {
      waitOn = { fit: choice.fit, fitsHere: choice.fitsHere !== false }
      const fit = choice.fit.filter((t) => !refusedSeen.has(t.name))
      const parkedAtStart = new Set(fit.filter((t) => isParked(t.name)).map((t) => t.name))
      // THE SEND CHECK FIRST: a run it would keep here does not wait for a target
      run.keepHere(choice.stay)
      const before = await glob()
      const checked = await presend(recheck ?? fit, before)
      recheck = null
      if (checked === null) return 'here'
      // the bound counts from here: the send check is not part of the wait
      const since: number = boundFrom ?? now()
      boundFrom = since
      const fast = await small()
      const label = `vitest ${process.argv.slice(2).join(' ')}`.trim().slice(0, 120)
      const real: Take = () => trySlot(opts, fast)
      const forWhat = choice.fitsHere === false ? 'a target' : 'a local slot or a target'
      // WHERE IT MAY GO, at the wait's start, for its waiting file: the files it would send (after
      // --shard), this machine when it may run here, and the targets it fits (a refused one is not
      // among them)
      const where = { files: checked.expected.length, local: choice.fitsHere !== false, targets: fit.map((t) => t.name) }
      const waited = await waitForSlotOrTarget({
        fit,
        local: choice.fitsHere !== false,
        isParked,
        take: seams.take === undefined ? real : () => seams.take!(real),
        everyMs: opts.health?.rerouteEveryMs ?? REROUTE_EVERY_MS,
        since,
        boundMs: w.boundMs,
        heartbeatMs: w.heartbeatMs,
        closed: run.closedSignal,
        sleep: seams.sleep ?? abortableSleep,
        enter: async () => {
          if (w.dir === null) return null
          try {
            const q = await import('../queue/index.js')
            return q.enterWaiting(w.dir, { since, what: `${label} (waits for ${forWhat})`, kind: 'vitest', tree: q.treeName(process.cwd()), ...where })
          } catch {
            return null
          }
        },
        say,
        first: `dvitest: ${choice.reason} — this run waits for ${forWhat}`,
        now,
        // a target whose policy the route did not ask (it was parked): asked now, but never past the
        // wait's bound or a Ctrl-C; a refused one leaves the wait, and nothing is asked of a target
        // whose policy has not answered
        // (the one read of the round: the state is asked only on its answer, never on a second read
        // that could say otherwise)
        refuse: async (t, signal, ms) => {
          const a = await within(policy(t), signal, ms)
          if (a?.refuse !== undefined) refusedSeen.add(t.name)
          return a === null ? undefined : (a.refuse ?? null)
        },
        admit: async (t, signal, ms) => {
          if (signal.aborted || ms <= 0) return 'stopped'
          return askSlot(t, Math.min(answerMs, ms), signal, { note: healthNote(t.name), cut: ms < answerMs })
        },
        ...(hint === null ? {} : { full: (t: Target) => hint(t, 'wait') !== null }),
      })
      // EVERY TARGET IT WAITED FOR WAS REFUSED: the run is refused (it does not run here instead)
      if (waited.kind === 'refused') {
        const a = await policy({ name: waited.target } as Target)
        return run.refuseRemote(a.refuse ?? waited.reason, a.fields)
      }
      if (waited.kind === 'closed') return 'gone'
      // THE LIMITED TARGET THE WAIT PICKED, kept before anything can keep the run here
      if (waited.kind === 'remote' && auto && limitOf(opts, waited.targets[0]!.name) !== undefined) limits.pick = waited.targets[0]!.name
      if (waited.kind === 'stopped') {
        say('dvitest: stopped — while it waited for a local slot or a target')
        process.exit(130)
        return 'gone'
      }
      // A RUN THAT NEVER RUNS HERE takes no slot in the wait, and at its bound no overflow slot
      if (waited.kind !== 'remote' && end.never !== null) {
        // (the wait takes no local slot for such a run; one that came anyway goes back)
        if (waited.kind === 'slot') waited.slot.release()
        return here(`${choice.reason}, and none came back in ${Math.round((now() - since) / 1000)}s`)
      }
      if (waited.kind !== 'remote') {
        if (waited.kind === 'slot') say('dvitest: this run stays here — a local slot is free')
        else if (waited.kind === 'unusable') say('dvitest: this run stays here — the queue could not be used while it waited')
        else if (choice.fitsHere === false) say(`dvitest: this run stays here — ${choice.reason}`)
        else say(`dvitest: this run stays here — ${choice.reason}, and no local slot after ${Math.round((now() - since) / 1000)}s: past the queue's bound, it takes the overflow slot`)
        run.keepHere(choice.stay)
        if (waited.kind === 'slot') run.keepSlot(waited.slot, waited.waitedMs, since)
        else run.waitedSince(since)
        return 'here'
      }
      // a send that falls back here keeps the wait's bound
      run.waitedSince(since)
      routeWaitMs = now() - since
      // THE SELECTION AT SEND TIME: what goes is globbed from the tree as it is now, and the checks
      // (size, traits, localOnly) were made on the list from before the wait
      specs = null
      const fresh = await glob()
      const key = (l: TestSpecification[]) => l.map((x) => `${x.project.name}\0${x.moduleId}`).sort().join('\n')
      if (key(fresh) !== key(before)) {
        run.keepHere('files changed while waiting')
        return here(`its test files changed while it waited (${before.length} before, ${fresh.length} now)`)
      }
      // A LIMIT IS NO PARK, AND NOR IS A BUSY SLOT: a target the wait took because its limit has room,
      // or because its broker now has a free slot, says so; only a parked one is "no longer parked".
      // After a send, why it was full there decides (a limited slot target can be full either way)
      const took = waited.targets[0]!
      const why = parkedAtStart.has(took.name) ? 'is no longer parked' : slotFullAtSend.has(took.name) ? 'has a free slot' : auto && limitOf(opts, took.name) !== undefined ? 'has room under its limit' : took.slot !== undefined ? 'has a free slot' : 'is no longer parked'
      say(`dvitest: target "${took.name}" ${why} — this run goes there`)
      choice = { kind: 'remote' as const, targets: waited.targets }
    }
    if (choice.kind === 'local') {
      if (end.never !== null) return here(choice.reason)
      if (keep !== null) run.keepSlot(keep, 0)
      if (!choice.quiet) say(`dvitest: this run stays here — ${choice.reason}`)
      // THE JOURNAL says why a run that could have gone stayed
      if (choice.stay !== undefined) run.keepHere(choice.stay)
      return 'here'
    }
    if (choice.kind !== 'remote') throw new Error(`dvitest: an unknown route choice (${(choice as { kind: string }).kind})`)
    const go = choice
    // THE LIMITED TARGET THE ROUTE OR THE WAIT PICKED, for every row of the run
    if (auto && limitOf(opts, go.targets[0]!.name) !== undefined) limits.pick = go.targets[0]!.name
    // THE ROW SAYS which route rule sent the run (preferFiles, neverLocal), when one did
    const routedBy = go.routedBy ?? (end.never === null ? undefined : `neverLocal: ${end.never}`)
    const t0 = Date.now()
    const all = await glob()
    const pre = await presend(go.targets, all)
    if (pre === null) return 'here'
    const { first, g, cwdRel, stayHere, envOf, list, links, cfg, expected } = pre
    const stage = await openStage(cache, g.top, g.key)
    const into = mkdtempSync(join(tmpdir(), 'dvitest-result-'))
    let keepInto = false
    let after = null as (() => never) | null
    try {
      // THE SEND CHECK: the one list, staged and scanned; names and rules, never a value
      let set: SendSet
      try {
        // a TEST SEAM: what a cell runs between the list and the staging (a link it changes there)
        await (globalThis as Record<symbol, (() => unknown) | undefined>)[AFTER_LIST]?.()
        const files = stageSend(list, stage.dir)
        // A LINK CHANGED SINCE THE SHAPE CHECK READ IT: the staged copy is what goes
        const moved = linksMoved(links, stage.dir, files)
        if (moved.length > 0) {
          const named = moved.slice(0, 3).join(', ') + (moved.length > 3 ? ` and ${moved.length - 3} more` : '')
          stayHere(`a link changed while the run was being staged: ${named}. Run again.`, `links changed while staged: ${named}`)
          return 'here'
        }
        set = scanStaged({ ...list, files, dir: stage.dir }, cache)
      } catch (e) {
        return here(`the send check could not read the tree (${(e as Error).message.split('\n')[0]})`)
      }
      if (set.ancestry !== null) {
        stayHere(`${set.ancestry}. Run here.`, 'history: merge base not on the remote branch')
        return 'here'
      }
      if (set.since !== 'merge-base') {
        const why = set.since === 'no-remote' ? 'no remote ref to compare with' : 'no history in common with the remote branch'
        say(`dvitest: ${why} — every file was scanned, and the target gets no history before this run's snapshot`)
      }
      if (set.findings.length > 0) {
        const list = set.findings.map((f) => `${f.file} (${f.rule})`).join(', ')
        // why a matched string counts as new: names the file and the rule, never the string
        const why = set.remote === null ? ' (no remote ref to compare with: every match counts)' : set.knownError !== null ? ` (${set.knownError}: every match counts)` : ''
        stayHere(`a file that is not on the remote branch looks like a credential: ${list}${why}. Ignore it in .gitignore, or move it out of the tree.`, `send check: ${list}`)
        return 'here'
      }
      const shown = internal ?? filters
      say(`dvitest: sending ${all.length} test file${all.length === 1 ? '' : 's'}${shown.length > 0 ? ` (${shown.join(' ')})` : ''} to target "${first.name}"`)
      const id = runId(Date.now())
      const up = cwdRel === '' ? '.' : cwdRel.split(/[\\/]/).map(() => '..').join('/')
      const command = ['node', ...targetCommand(process.argv)]
      // WHAT VITEST DERIVES FROM CI, as resolved here (config.ts, script.ts)
      const update = vitest.config.snapshotOptions?.updateSnapshot
      const ci = { allowOnly: vitest.config.allowOnly === true, updateSnapshot: update === 'new' || update === 'none' ? update : undefined, unset: providersNotSet(env) } as const
      const ctl = new AbortController()
      const onSignal = () => ctl.abort()
      // THE HISTORY: the snapshot of what was scanned and sent, on top of the remote branch's own
      // history (sendcheck.ts); never HEAD, whose commits may hold what the scan never read
      const head = set.snapshot
      if (head === null) return here('the send check made no snapshot to send')
      if (set.store === null) return here('the send check made no snapshot to send')
      const history = { head, base: g.base, repo: set.store }
      // THE LIST OF WHAT WAS SENT goes with it, for the target's tree check (script.ts)
      let sentFile: string
      try {
        sentFile = writeSent(set.dir, set.sent)
      } catch (e) {
        return here(`the list of what is sent could not be written (${(e as Error).message.split('\n')[0]})`)
      }
      // THE SCRIPT OF EACH TARGET, made once: the text scanned below is the text that goes
      const scripts = new Map<string, string>()
      for (const t of go.targets) {
        scripts.set(
          t.name,
          targetScript({
            run: id,
            up,
            history: t.history === false ? null : { gitDir: defaultGitDir(t, g.key), branch: g.branch, head, base: g.base },
            requires: { node: opts.requires?.node, tools: opts.requires?.tools },
            install: opts.install,
            env: envOf.get(t.name) ?? [],
            ...(opts.pathPrepend === undefined ? {} : { pathPrepend: opts.pathPrepend }),
            localTop: g.top,
            command,
            ci,
            treeCheck: true,
            ...(t.wrap === undefined ? {} : { wrap: t.wrap }),
            ...(t.slot === undefined ? {} : { slot: { ...t.slot, leaseMaxMs: (opts.leaseMaxMin ?? LEASE_MAX_MIN) * 60_000, leaseMaxMin: opts.leaseMaxMin ?? LEASE_MAX_MIN } }),
          }),
        )
      }
      // EVERY BYTE THAT GOES TO A TARGET BESIDES THE FILES, through the same content scan as the files,
      // before any transport call: the whole script (whatever went into it), the list of the sent
      // paths, and the target's own settings a transport passes on, named; then THE WALL, a built-in
      // transport's whole run rehearsed with every program it would start scanned as it would start
      // it (transports.ts): its command line, its stdin, its folder. Names the part, never the value
      let sentText: string
      try {
        sentText = readFileSync(join(set.dir, sentFile), 'latin1')
      } catch (e) {
        return here(`the list of what is sent could not be read (${(e as Error).message.split('\n')[0]})`)
      }
      for (const t of go.targets) {
        const settings = [t.host ?? '', t.dir ?? '', ...(t.ssh ?? []), defaultGitDir(t, g.key), t.rtest ?? '', t.slot?.socket ?? '']
        const hit = scanOutbound(
          [scripts.get(t.name)!, sentText, settings.join('\n')],
          [
            ['install command', opts.install ?? ''],
            ...command.map((w) => ['command-line argument', w] as const),
            ['branch name', [g.branch ?? '', g.base?.name ?? ''].join('\n')],
            ['requires value', [String(opts.requires?.node ?? ''), ...(opts.requires?.tools ?? [])].join('\n')],
            ...(envOf.get(t.name) ?? []).map(([, v]) => ['variable value', v] as const),
            ['sent path', set.sent.map((e) => e.rel).join('\n')],
            ['target setting', settings.join('\n')],
          ],
        ) ?? await rehearseOutbound({
          target: t,
          run: id,
          top: g.top,
          cwd: process.cwd(),
          script: scripts.get(t.name)!,
          history: t.history === false ? null : history,
          send: { dir: set.dir, files: [...set.files, sentFile] },
          answerMs: opts.health?.answerMs ?? ANSWER_MS,
          gitDir: defaultGitDir(t, g.key),
          signal: ctl.signal,
          onStderr: () => {},
        })
        if (hit !== null) {
          run.keepHere(`outbound: ${hit.part} (${hit.rule})`)
          return here(`the ${hit.part} that would go to the target looks like a credential (${hit.rule}). Remove it, or run here.`, t.name)
        }
      }
      // CTRL-C ENDS THE TRANSPORT, BOUNDED: vitest's own handlers would exit at once, before the run's
      // input on the target is closed and this side's folders are gone, so while the run is away they are
      // set aside, and put back after it, on every path. Nothing waits for the target to report back
      const saved = { SIGINT: process.rawListeners('SIGINT'), SIGTERM: process.rawListeners('SIGTERM') }
      process.removeAllListeners('SIGINT')
      process.removeAllListeners('SIGTERM')
      process.on('SIGINT', onSignal)
      process.on('SIGTERM', onSignal)
      let outcome
      try {
        // DECIDED BEFORE THE SEND, for the line the send says; a bound spent during the send keeps the run here (checked again below)
        again = mayWaitAgain()
        slotFullAtSend.clear()
        outcome = await remoteRun(
          {
            opts,
            targets: go.targets,
            top: g.top,
            cwd: process.cwd(),
            run: id,
            history,
            send: { dir: set.dir, files: [...set.files, sentFile] },
            gitDir: (t: Target) => defaultGitDir(t, g.key),
            localVersion: vitest.version,
            expected,
            into,
            script: (t: Target) => scripts.get(t.name)!,
            queueDir: cfg?.enabled === true ? cfg.dir : null,
            ...treeOf(),
            route: auto ? 'auto' : 'manual',
          },
          {
            out: say,
            ask: async (t) => {
              claims?.keep(t.name)
              const a = await policy(t)
              if (a.refuse !== undefined) refusedSeen.add(t.name)
              return a
            },
            stderr: (c) => process.stderr.write(c),
            transportFor,
            isParked,
            park: (name, until) => park(cache, keyOf(name), until),
            health: (name, o) => healthNote(name)(o),
            admit: (t, signal) => readSlot(t, answerMs, signal, { note: healthNote(t.name) }),
            now: Date.now,
            signal: ctl.signal,
            limitNote: (target, why, said, folder) => limits.note(target, why, 'dispatch', said, folder),
            slotFull: (target) => slotFullAtSend.add(target),
            rewait: again,
            ...(seams.limitLockMs === undefined ? {} : { limitLockMs: seams.limitLockMs }),
          },
        )
      } finally {
        process.off('SIGINT', onSignal)
        process.off('SIGTERM', onSignal)
        for (const [sig, fns] of Object.entries(saved)) for (const fn of fns) process.on(sig, fn as () => void)
      }
      switch (outcome.kind) {
        case 'local':
          // EVERY TARGET WAS FULL AT THE SEND (another run took the last place after this one's hint):
          // the run waits again, while its bound allows, as a run that found them full at the route
          // (and the bound is asked again here: one spent during the send keeps the run here at once,
          // with no second send check and no wait)
          if (outcome.full === true && waitOn !== null && again && mayWaitAgain()) {
            boundFrom ??= routedAt
            recheck = go.targets.filter((t) => !refusedSeen.has(t.name))
            choice = { kind: 'local' as const, reason: 'every target it was sent to was full at the send', quiet: false, stay: 'no healthy target', fit: waitOn.fit, fitsHere: waitOn.fitsHere, ...(end.never === null ? {} : { never: end.never }) }
            continue
          }
          return here(outcome.reason)
        case 'refused':
          return run.refuseRemote(outcome.message, outcome.fields)
        case 'stopped': {
          const target = outcome.target
          // exit only after the folders are gone (process.exit does not run `finally`)
          const ending = outcome.ending
          after = () => {
            say(stoppedLine(target, ending))
            return process.exit(130)
          }
          return 'gone'
        }
        case 'red':
          if (cfg?.enabled === true) recordAdmit(cfg.dir, { budget: cfg.budget, kind: 'vitest', bypassed: false, waitedMs: routeWaitMs, remote: { target: outcome.target, resultMs: outcome.ms, failed: outcome.why, result: 'error', ...(outcome.waitMs === undefined ? {} : { waitMs: outcome.waitMs }), ...(outcome.runMs === undefined ? {} : { runMs: outcome.runMs }) }, ...(routedBy === undefined ? {} : { routedBy }), limit: { ...outcome.limit, ...limits.facts() }, fields: outcome.fields })
          throw new Error(`dvitest: target "${outcome.target}": ${outcome.why} — the run is RED`)
        case 'merged': {
          keepInto = true
          const cleanup = () => rmSync(into, { recursive: true, force: true })
          vitest.config.mergeReports = outcome.blobDir
          run.markRemote({ target: outcome.target, resultMs: Date.now() - t0, routeWaitMs, limit: { ...outcome.limit, ...limits.facts() }, ...(outcome.waitMs === undefined ? {} : { waitMs: outcome.waitMs }), ...(outcome.runMs === undefined ? {} : { runMs: outcome.runMs }), ...(routedBy === undefined ? {} : { routedBy }), rc: outcome.rc, fields: outcome.fields, cfg })
          vitest.onClose(cleanup)
          process.once('exit', cleanup)
          return 'gone'
        }
      }
      // every outcome is handled above
      throw new Error(`dvitest: an unknown remote outcome (${(outcome as { kind: string }).kind})`)
    } finally {
      stage.close()
      if (!keepInto) rmSync(into, { recursive: true, force: true })
      if (after !== null) after()
    }
  }
}

/** The run's tree (a folder name) for its in-flight file; none when the folder cannot be read. */
function treeOf(): { tree?: string } {
  try {
    return { tree: treeName(process.cwd()) }
  } catch {
    return {}
  }
}

/** What a Ctrl-C says: it stopped HERE; then only what is known of the far side: nothing had started
 *  there, or the server ends the run (within the transport's bound, when it has one). No answer from
 *  the far side is waited for. */
export function stoppedLine(target: string, ending?: { withinS?: number }): string {
  if (ending === undefined) return `dvitest: stopped here; nothing had started on target "${target}"`
  if (ending.withinS === undefined) return `dvitest: stopped here; the server on target "${target}" was asked to end the run`
  return `dvitest: stopped here; the server ends the run on target "${target}" within ${ending.withinS} s`
}
