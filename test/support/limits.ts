// Helpers for the cells of a target's limit (`maxInFlight` in `limits.json`, beside the machine
// file): a machine file and a limits file in a folder of the cell's own, the project's options merged
// with them (as dvitest() does), and tickets of other runs in a queue folder, held with real kernel
// locks in this process (a probe opens its own descriptor, so a lock held here reads as held).
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tryKernelLock, type LockAnswer } from '../../src/queue/kernel-lock.js'
import { mergeMachineTargets } from '../../src/remote/machine.js'
import { remoteRun, type Outcome, type RemoteDeps, type RemoteInput } from '../../src/remote/run.js'
import type { RemoteOptions, Target, Transport, TransportRun } from '../../src/remote/types.js'
import { REPO, tempDir } from './fixture.js'
import { sleep, waitFor } from './queue.js'
import { tarOf } from './tar.js'

/** A machine target of the cells: ssh to a placeholder host (the cells inject the transport). */
export const machineTarget = (name: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ name, transport: 'ssh', host: `${name}.example`, ...extra })

export interface LimitFiles {
  dir: string
  targetsFile: string
  limitsFile: string
  env: Record<string, string | undefined>
}

/** A targets.json (0600) with `targets`, and a limits.json (0600) beside it: `limits` as JSON, or a
 *  string written as it is, or null for no limits file. */
export function limitFiles(targets: Record<string, unknown>[], limits: unknown): LimitFiles {
  const dir = tempDir()
  const targetsFile = join(dir, 'targets.json')
  writeFileSync(targetsFile, JSON.stringify({ targets }))
  chmodSync(targetsFile, 0o600)
  const limitsFile = join(dir, 'limits.json')
  if (limits !== null) {
    writeFileSync(limitsFile, typeof limits === 'string' ? limits : JSON.stringify(limits))
    chmodSync(limitsFile, 0o600)
  }
  return { dir, targetsFile, limitsFile, env: { DVITEST_TARGETS_FILE: targetsFile } }
}

/** The options of a project that opts in to the machine file, merged with it (and so with the
 *  limits file beside it), as dvitest() merges them. */
export function mergedOpts(f: LimitFiles, own: Partial<RemoteOptions> & Record<string, unknown> = {}): RemoteOptions & Record<string | symbol, unknown> {
  return mergeMachineTargets({ machineTargets: true, route: 'auto', ...own } as RemoteOptions, f.env, () => {}).opts as RemoteOptions & Record<string | symbol, unknown>
}

/** The merged target named `name`, with `transport` put in its place (the limit is by name). */
export function withTransport(opts: RemoteOptions, transport: Target['transport']): Target[] {
  const ts = (opts.targets ?? []).map((t) => ({ ...t, transport }))
  opts.targets = ts
  return ts
}

const held: Extract<LockAnswer, { kind: 'held' }>[] = []

/** Release every ticket a cell holds. */
export function releaseTickets(): void {
  for (const h of held.splice(0)) h.release()
}

/** A ticket file in `<queue>/remote/` named `name`, with `label` as its text (a label of another
 *  run by default), its lock HELD here until `release` (or releaseTickets). */
export function heldTicket(queue: string, name: string, label?: string | object): { path: string; release: () => void } {
  mkdirSync(join(queue, 'remote'), { recursive: true })
  const path = join(queue, 'remote', name)
  const text = typeof label === 'string' ? label : JSON.stringify(label ?? { runId: name.split('.')[0], target: 'unknown', since: 1, files: 1 })
  writeFileSync(path, `${text}\n`)
  const h = tryKernelLock(path, { create: false })
  if (h.kind !== 'held') throw new Error(`the ticket ${name} could not be held: ${h.kind}`)
  held.push(h)
  return { path, release: () => h.release() }
}

/** A label of another run's ticket for `target`. */
export const labelFor = (runId: string, target: string) => ({ runId, target, since: 1, files: 1 })

/** A FIFO at `<queue>/remote/<name>`: a ticket of ours by its name that cannot be probed as a file. */
export function fifoTicket(queue: string, name: string): string {
  mkdirSync(join(queue, 'remote'), { recursive: true })
  const path = join(queue, 'remote', name)
  execFileSync('mkfifo', [path])
  return path
}

export const remoteNames = (queue: string): string[] => {
  try {
    return readdirSync(join(queue, 'remote')).toSorted()
  } catch {
    return []
  }
}

// ---- in this process: one remote run (remoteRun) with a fake transport that records its calls ----

export const VERSION = '5.1.2'
export const intact = (run = 'r1'): Buffer => tarOf({ [`blob/${run}.json`]: JSON.stringify([['1', '2', '3', null, 1, '4'], VERSION, [], [], {}]), rc: '0\n', top: '/target/top', modules: `{"run":"${run}","modules":[],"own":[]}` })

export interface Dispatched {
  outcome: Outcome
  /** `probe <t>` and `run <t>`, in order. */
  calls: string[]
  lines: string[]
  notes: [string, string][]
}

/** The parts a fake target plays: `not-ready` (125 before the start), `die-after` (started, then the
 *  connection is lost: RED), `ok`. */
export type Play = 'ok' | 'not-ready' | 'die-after'

/** remoteRun over `targets` (default: the merged ones) with a fake transport. */
export async function dispatch(opts: RemoteOptions, queue: string | null, o: { targets?: Target[]; route?: 'auto' | 'manual'; play?: Record<string, Play>; deps?: Partial<RemoteDeps>; run?: string; into?: string } = {}): Promise<Dispatched> {
  const calls: string[] = []
  const lines: string[] = []
  const notes: [string, string][] = []
  const run = o.run ?? 'r1'
  const tr: Transport = {
    name: 'fake',
    async probe(t) {
      calls.push(`probe ${t.name}`)
    },
    async run(r: TransportRun) {
      calls.push(`run ${r.target.name}`)
      const play = o.play?.[r.target.name] ?? 'ok'
      if (play === 'not-ready') return { code: 125, stdout: Buffer.alloc(0) }
      r.onStderr(Buffer.from(`dvitest: started ${r.run}\n`))
      if (play === 'die-after') return { code: 255, stdout: Buffer.alloc(0) }
      return { code: 0, stdout: intact(run) }
    },
  }
  const targets = o.targets ?? opts.targets ?? []
  const input: RemoteInput & { route?: string } = {
    opts: { ...opts, health: { answerMs: 2000, parkMs: 60_000 } },
    targets,
    top: '/local/top',
    cwd: '/local/top',
    run,
    script: () => 'true',
    expected: [],
    history: null,
    gitDir: () => '/g',
    localVersion: VERSION,
    into: o.into ?? tempDir(),
    send: { dir: '/local/stage', files: [] },
    queueDir: queue,
    route: o.route ?? 'auto',
  }
  const deps = {
    out: (l: string) => lines.push(l),
    stderr: () => {},
    transportFor: () => tr,
    isParked: () => false,
    park: () => {},
    now: Date.now,
    signal: new AbortController().signal,
    ask: async () => ({ fields: {} }),
    limitNote: (target: string, why: string) => notes.push([target, why]),
    ...o.deps,
  } as RemoteDeps
  const outcome = await remoteRun(input as RemoteInput, deps)
  return { outcome, calls, lines, notes }
}

/** The targets a dispatch sent the run to (`run <t>` calls). */
export const ranOn = (d: Dispatched): string[] => d.calls.filter((c) => c.startsWith('run ')).map((c) => c.slice(4))

// ---- real processes: one remote run per process (limit-runner.mjs), on dist ----

const RUNNER = join(REPO, 'test', 'support', 'limit-runner.mjs')
const kids = new Set<ChildProcess>()

export interface RunnerSpec {
  targetsFile: string
  queueDir: string
  run: string
  /** The target names to try, in order (all from the machine file). */
  targets: string[]
  route?: 'auto' | 'manual'
  answerMs?: number
  /** A tar of the run's whole result (for `run`), written by the cell. */
  result: string
  into: string
  /** Per target: the probe (`ok`, `silent`, `pause`: it waits for `resume`), the transport
   *  (`hold`: it waits for `finish`; `ok`), and `transportFor: 'throw'`. */
  parts?: Record<string, { probe?: 'ok' | 'silent' | 'pause'; run?: 'hold' | 'ok'; transportFor?: 'throw' }>
  /** The targets whose count pauses (after the count, before the ticket) until `resume`. */
  pauseAfterCount?: string[]
}

export interface Runner {
  child: ChildProcess
  lines: () => string[]
  has: (line: string) => boolean
  /** Send a word on its input: `resume`, `finish`, `abort`. */
  tell: (word: string) => void
  done: () => Promise<{ kind: string; target?: string; reason?: string; limit?: Record<string, number> }>
  exited: Promise<void>
}

export function runner(spec: RunnerSpec): Runner {
  const child = spawn(process.execPath, [RUNNER, JSON.stringify(spec)], { stdio: ['pipe', 'pipe', 'inherit'] })
  kids.add(child)
  let out = ''
  child.stdout!.on('data', (d) => (out += d))
  const exited = new Promise<void>((r) => child.once('exit', () => r()))
  const lines = () => out.split('\n').filter(Boolean)
  return {
    child,
    lines,
    has: (l) => lines().includes(l),
    tell: (w) => void child.stdin!.write(`${w}\n`),
    exited,
    done: async () => {
      await waitFor(() => lines().some((l) => l.startsWith('done ')), 30_000, `run ${spec.run} to end`)
      return JSON.parse(lines().find((l) => l.startsWith('done '))!.slice(5))
    },
  }
}

/** Every line a runner says, once one of `want` is among them. */
export async function until(r: Runner, want: string[], what = want.join(' or ')): Promise<string> {
  await waitFor(() => want.some((w) => r.has(w)) || r.lines().some((l) => l.startsWith('done ')), 30_000, what)
  return want.find((w) => r.has(w)) ?? 'done'
}

export async function killRunners(): Promise<void> {
  for (const c of kids) {
    if (c.exitCode === null && c.signalCode === null) {
      const gone = new Promise((r) => c.once('exit', r))
      c.kill('SIGKILL')
      await gone
    }
  }
  kids.clear()
}

/** How many live attempts another process lists for `target` in `queue` (listInFlight), with the
 *  files it could not read. */
export async function countElsewhere(queue: string, target: string): Promise<{ live: number; unreadable: number }> {
  const c = spawn(process.execPath, [RUNNER, JSON.stringify({ count: { queueDir: queue, target } })], { stdio: ['ignore', 'pipe', 'inherit'] })
  kids.add(c)
  let out = ''
  c.stdout!.on('data', (d) => (out += d))
  await new Promise((r) => c.once('exit', r))
  kids.delete(c)
  return JSON.parse(out.trim())
}

export { sleep }
