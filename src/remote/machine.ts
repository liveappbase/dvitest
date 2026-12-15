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
// This module loads no vitest: a tool outside a run reads the file through the `./targets` export.
import { closeSync, fstatSync, openSync, readFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { checkRemoteOptions } from './config.js'
import { MACHINE_FILE_BROKEN, MACHINE_FILE_PROBLEM } from './route.js'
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

/** Read and check the machine file. Never throws. */
export function readMachineFile(env: Record<string, string | undefined> = process.env, owner: Owner | null = me()): MachineFile {
  const path = machineFilePath(env)
  if (path === null) return { path, targets: [], problem: null }
  const broken = (problem: string): MachineFile => ({ path, targets: [], problem })
  let text: string
  let fd: number
  try {
    fd = openSync(path, 'r')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { path, targets: [], problem: null }
    return broken(`it cannot be opened: ${(e as Error).message.split('\n')[0]}`)
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) return broken('it is not a file')
    if (owner !== null) {
      if (st.uid !== owner.uid) return broken('it is not owned by you')
      if ((st.mode & 0o002) !== 0) return broken('it is writable by others')
      if ((st.mode & 0o020) !== 0 && st.gid !== owner.gid) return broken('it is writable by its group, which is not your own group')
    }
    text = readFileSync(fd, 'utf8')
  } catch (e) {
    return broken(`it cannot be read: ${(e as Error).message.split('\n')[0]}`)
  } finally {
    closeSync(fd)
  }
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
  return { path, targets: targets as Target[], problem: null }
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
  return { opts: { ...opts, targets: [...(opts.targets ?? []), ...kept] }, machineFile: f.path, fromMachine: new Set(kept.map((t) => t.name)) }
}
