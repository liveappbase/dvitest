// THE MACHINE FILE: which machines THIS computer may send runs to. A fact of the computer, not of
// a project, so it lives outside every project: `DVITEST_TARGETS_FILE`, else
// `$XDG_CONFIG_HOME/dvitest/targets.json`, else `~/.config/dvitest/targets.json`. No file: no
// machine targets.
//
// A PROJECT OPTS IN, visibly: its config says `machineTargets: true`, and only then do the file's
// targets join the project's (after them; a name in both keeps the project's). A project without it
// never reads the file.
//
// THE FILE HOLDS TARGETS AND NOTHING ELSE: `{ "targets": [ ... ] }`, each target with only the keys a
// target has (name, transport rtest or ssh, host, ssh, rtest, traits, dir, gitDir, history, env,
// maxFiles, preferFiles, slot, paused). How a project runs (install, requires, env names, targetEnv,
// pathPrepend, traitsFor, localOnly, neverLocal, neverLocalMaxMin, leaseMaxMin) is the project's
// config.
//
// A BROKEN FILE IS NO FILE, said once: bad JSON, an unknown key, a bad value, anything the config
// check refuses, a file not owned by the user, or one others may write. The run never fails for it:
// it gets no machine targets and one line naming the file and why, and a DVITEST_TARGET no target
// has (it may be one of the file's) runs here. The owner and the mode come from
// `fstat` on the OPEN descriptor, so a file swapped after the check is not read. A group-writable
// file is refused unless its group is the user's own primary group (a 0664 file under a umask of
// 002).
//
// THE LIMITS FILE: `limits.json` beside the machine file (the same folder, however its path was
// found), `{ "maxInFlight": { "<target>": N } }`: this computer sends at most N runs at once to that
// machine target (run.ts counts them). A file of its own because an older dvitest refuses the whole
// machine file for a key it does not know, and would then have no machine targets at all; an older
// dvitest never opens this one. It is read only for a project that opts in, and limits only the
// targets that came from the machine file. The same owner and mode check as the machine file. A
// bad entry, a name the machine file lacks, a target with preferFiles, and a key of a newer dvitest
// are ignored; a broken file gives no limits. None of it is said on a run: `dvitest targets` shows it.
//
// This module loads no vitest: a tool outside a run reads the file through the `./targets` export.
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { userInfo } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { isLimit, MAX_IN_FLIGHT } from '../queue/record.js'
import { checkRemoteOptions } from './config.js'
import { MACHINE_FILE_BROKEN, MACHINE_FILE_PROBLEM, MACHINE_LIMITS } from './route.js'
import type { RemoteOptions, Target } from './types.js'

/** The variable that names another machine file. */
export const TARGETS_FILE_ENV = 'DVITEST_TARGETS_FILE'

/** The machine file's path, or null when there is no HOME and no XDG_CONFIG_HOME to put it in. */
export function machineFilePath(env: Record<string, string | undefined> = process.env): string | null {
  const named = env[TARGETS_FILE_ENV]
  if (named !== undefined && named !== '') return named
  const xdg = env.XDG_CONFIG_HOME
  if (xdg !== undefined && isAbsolute(xdg)) return join(xdg, 'dvitest', 'targets.json')
  const home = env.HOME
  if (home === undefined || home === '') return null
  return join(home, '.config', 'dvitest', 'targets.json')
}

export interface MachineFile {
  /** The file read, or null when it has no place. */
  path: string | null
  /** Its targets; none when the file is missing or broken. */
  targets: Target[]
  /** Why a file that is there is not used, or null. */
  problem: string | null
  /** The real path the file was read from (every link followed, once), when it was there: its
   *  limits file is read beside THIS, never from the path resolved again. */
  real?: string
}

/** Who the file must belong to: the user and their primary group. */
export interface Owner {
  uid: number
  gid: number
}

function me(): Owner | null {
  if (typeof process.getuid !== 'function') return null
  let gid: number
  try {
    gid = userInfo().gid
  } catch {
    gid = typeof process.getgid === 'function' ? process.getgid() : -1
  }
  return { uid: process.getuid(), gid }
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

/** A file of this user's own, read through its OPEN descriptor: its text, null when it is not there,
 *  or why it is not used. */
function ownFile(path: string, owner: Owner | null): { text: string } | null | { problem: string } {
  let fd: number
  try {
    // NON-BLOCKING: a FIFO with no writer would hold the open (and the run) before the file check
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    return { problem: `it cannot be opened: ${(e as Error).message.split('\n')[0]}` }
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) return { problem: 'it is not a file' }
    if (owner !== null) {
      if (st.uid !== owner.uid) return { problem: 'it is not owned by you' }
      if ((st.mode & 0o002) !== 0) return { problem: 'it is writable by others' }
      if ((st.mode & 0o020) !== 0 && st.gid !== owner.gid) return { problem: 'it is writable by its group, which is not your own group' }
    }
    return { text: readFileSync(fd, 'utf8') }
  } catch (e) {
    return { problem: `it cannot be read: ${(e as Error).message.split('\n')[0]}` }
  } finally {
    closeSync(fd)
  }
}

/** Read and check the machine file. Never throws. */
export function readMachineFile(env: Record<string, string | undefined> = process.env, owner: Owner | null = me()): MachineFile {
  const path = machineFilePath(env)
  if (path === null) return { path, targets: [], problem: null }
  // THE REAL LOCATION, resolved ONCE by the OS's own realpath (node's JS one takes a `..` away
  // lexically, before it follows the link): the file is read from it, and its limits beside it
  let real: string
  try {
    real = realpathSync.native(path)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { path, targets: [], problem: null }
    return { path, targets: [], problem: `it cannot be opened: ${(e as Error).message.split('\n')[0]}` }
  }
  const broken = (problem: string): MachineFile => ({ path, targets: [], problem, real })
  const read = ownFile(real, owner)
  if (read === null) return { path, targets: [], problem: null }
  if ('problem' in read) return broken(read.problem)
  const text = read.text
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return broken('it is not JSON')
  }
  if (!isObject(data)) return broken('it must be an object, { "targets": [ ... ] }')
  const unknown = Object.keys(data).find((k) => k !== 'targets')
  if (unknown !== undefined) return broken(`unknown key "${unknown}" (the file holds "targets" only; how a project runs is its own config)`)
  const targets: unknown = data.targets ?? []
  if (!Array.isArray(targets) || targets.some((t) => !isObject(t))) return broken('targets must be a list of objects')
  try {
    checkRemoteOptions({ targets: targets as Target[] })
  } catch (e) {
    return broken((e as Error).message.replace(/^dvitest: /, ''))
  }
  return { path, targets: targets as Target[], problem: null, real }
}

/** The limits file's name, beside the machine file. */
export const LIMITS_FILE = 'limits.json'

/** The limits file's path: beside the real file the machine file was read from (`from`, its read),
 *  else beside the real path of the machine file now, or null when that has no place. */
export function limitsFilePath(env: Record<string, string | undefined> = process.env, from?: MachineFile): string | null {
  if (from?.real !== undefined) return join(dirname(from.real), LIMITS_FILE)
  const m = machineFilePath(env)
  if (m === null) return null
  try {
    return join(dirname(realpathSync.native(m)), LIMITS_FILE)
  } catch {
    // no machine file there: no machine targets, so nothing is limited; named beside where it would be
    return join(dirname(m), LIMITS_FILE)
  }
}

/** The longest target name that takes a limit: a limited target's ticket is
 *  `<runId: 20>.<target>+<12 hex>.json`, and a file name holds at most 255 bytes. */
export const LIMIT_NAME_MAX = 255 - (20 + 1 + 1 + 12 + '.json'.length)

export interface LimitsFile {
  /** The file read, or null when it has no place. */
  path: string | null
  /** Its good entries, by target name (an integer from 1 to 1000); none when it is missing or broken. */
  maxInFlight: Record<string, number>
  /** Why a file that is there is not used, or null. */
  problem: string | null
  /** What it says that is not used, one line each (a bad entry, a key of a newer dvitest). */
  ignored: string[]
}

/** Read and check the limits file. Never throws. */
export function readLimitsFile(env: Record<string, string | undefined> = process.env, owner: Owner | null = me(), from?: MachineFile): LimitsFile {
  const path = limitsFilePath(env, from)
  const none = (problem: string | null): LimitsFile => ({ path, maxInFlight: {}, problem, ignored: [] })
  if (path === null) return none(null)
  const read = ownFile(path, owner)
  if (read === null) return none(null)
  if ('problem' in read) return none(read.problem)
  let data: unknown
  try {
    data = JSON.parse(read.text)
  } catch {
    return none('it is not JSON')
  }
  if (!isObject(data)) return none('it must be an object, { "maxInFlight": { "<target>": N } }')
  const ignored = Object.keys(data)
    .filter((k) => k !== 'maxInFlight')
    .map((k) => `key "${k}": not one this dvitest knows`)
  // an omitted map is no limit; an explicit null (or any non-object) is a broken file
  const given: unknown = 'maxInFlight' in data ? data.maxInFlight : {}
  if (!isObject(given)) return none('maxInFlight must be an object of "<target>": N')
  const maxInFlight: Record<string, number> = Object.create(null)
  for (const [name, n] of Object.entries(given)) {
    if (isLimit(n)) maxInFlight[name] = n
    else ignored.push(`"${name}": maxInFlight must be an integer from 1 to ${MAX_IN_FLIGHT}, not ${JSON.stringify(n) ?? String(n)}`)
  }
  return { path, maxInFlight, problem: null, ignored }
}

/** The limits that apply to the machine targets `targets`: a name the machine file lacks, and a
 *  target with preferFiles (not limited for now), are ignored, one line each. */
export function machineLimits(f: LimitsFile, targets: readonly Target[]): { maxInFlight: Record<string, number>; ignored: string[] } {
  const byName = new Map(targets.map((t) => [t.name, t]))
  const maxInFlight: Record<string, number> = Object.create(null)
  const ignored = [...f.ignored]
  for (const [name, n] of Object.entries(f.maxInFlight)) {
    const t = byName.get(name)
    if (t === undefined) ignored.push(`"${name}": not in the machine file`)
    else if (t.preferFiles !== undefined) ignored.push(`"${name}": it has preferFiles, and a target with preferFiles takes no limit`)
    else if (Buffer.byteLength(encodeURIComponent(name)) > LIMIT_NAME_MAX) ignored.push(`"${name}": its name is too long for a limit (at most ${LIMIT_NAME_MAX} characters: its ticket's file name must fit)`)
    else maxInFlight[name] = n
  }
  return { maxInFlight, ignored }
}

/** What the merge gives a project. */
export interface Merged<T extends RemoteOptions> {
  opts: T
  /** The machine file the targets came from (null: the project did not opt in, or no place). */
  machineFile: string | null
  /** The names of the targets that came from the file. */
  fromMachine: Set<string>
}

const SAID = Symbol.for('dvitest.machineSaid')
const AFTER_MACHINE_READ = Symbol.for('dvitest.test.afterMachineRead')
function sayOnce(out: (line: string) => void, line: string): void {
  const g = globalThis as unknown as Record<symbol, Set<string> | undefined>
  const said = (g[SAID] ??= new Set<string>())
  if (said.has(line)) return
  said.add(line)
  out(line)
}

/** THE ONE MERGE POINT: a project that says `machineTargets: true` gets the file's targets after
 *  its own. Any other project is returned as it is, and the file is not read. */
export function mergeMachineTargets<T extends RemoteOptions>(
  opts: T,
  env: Record<string, string | undefined> = process.env,
  out: (line: string) => void = (l) => process.stderr.write(`${l}\n`),
): Merged<T> {
  if (opts.machineTargets !== true) return { opts, machineFile: null, fromMachine: new Set() }
  const f = readMachineFile(env)
  // a TEST SEAM: what a cell does between the read of the machine file and the read of its limits
  ;(globalThis as Record<symbol, (() => void) | undefined>)[AFTER_MACHINE_READ]?.()
  if (f.problem !== null) {
    sayOnce(out, `dvitest: the machine file ${f.path} is not used (${f.problem}) — no machine targets`)
    // a DVITEST_TARGET that names one of its targets runs here, never fails the run; a run that
    // never runs here names the file's line when no target is left (route.ts)
    return { opts: { ...opts, [MACHINE_FILE_BROKEN]: true, [MACHINE_FILE_PROBLEM]: `the machine file ${f.path} is not used (${f.problem})` }, machineFile: f.path, fromMachine: new Set() }
  }
  const own = new Set((opts.targets ?? []).map((t) => t.name))
  const kept: Target[] = []
  for (const t of f.targets) {
    if (own.has(t.name)) sayOnce(out, `dvitest: machine target "${t.name}" in ${f.path} is not used — the project's config has a target of that name`)
    else kept.push(t)
  }
  // THE LIMITS of the targets that came from the file (a project's own target of a machine target's
  // name is not one of them)
  const limits = machineLimits(readLimitsFile(env, me(), f), kept).maxInFlight
  const merged = { ...opts, targets: [...(opts.targets ?? []), ...kept] }
  if (Object.keys(limits).length > 0) Object.defineProperty(merged, MACHINE_LIMITS, { value: Object.freeze(limits), enumerable: true })
  return { opts: merged, machineFile: f.path, fromMachine: new Set(kept.map((t) => t.name)) }
}
