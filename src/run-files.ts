// The test files of a run, as its journal row names them (`dvitest.files`, `errorFiles`,
// `errorFilesMore`). The row RECORDS WHAT VITEST OBSERVED, per file, and decides nothing: which
// files count as evidence is the reader's call.
//
// NAMES. A file is named by its path from the vitest root, `/` separators, the root and the file's
// folders taken by real path (so a root reached through a link names the same file) and its last
// part as vitest globbed it (a test file that is a link inside the project is named by its link
// path; where it points is never written). Only a canonical project name is written
// (record.ts, isProjectName): nothing outside the project. No usable root names nothing.
//
// COMPLETE OR ABSENT. A run's files are known only when every file it started with (its specs, from
// onTestRunStart) has a module at its end, every module can be named and has one of vitest's
// states, and the run has at most MAX_FILES names. Otherwise the whole hold is "files unknown" and
// its row has no `files` (a globalSetup that throws ends the run with no module; a worker that
// never started leaves its file out), even when another run of the hold was good. A spec and its
// module are matched by vitest's task id, the project and the file (two paths can share a task id):
// the runtime and the typecheck run of one file are two (both must end), with one name. Coverage is
// counted per key by distinct module objects: one module covers one spec, so two specs whose task
// ids collide need two modules. An end is
// checked against its own start only: runs that overlap give no file facts (plugin.ts). Under a
// config whose modules can be placeholders (preParse, browser mode) no run gives file facts
// (placeholderModules).
//
// ERRORS. An unhandled error names a file when its VITEST_TEST_PATH (the worker's current file at
// the error, never a cause) names a module of the same run; every other error is counted.
//
// THE FOLD, per hold: one map name -> state (a second, different state makes it `mixed`: the same
// file in two runs, or in two projects of one run), the error names and the error count, and
// whether any run ended under it. The cut (MAX_FILES) is applied once, at the row (runFacts).
import { isAbsolute, relative, sep } from 'node:path'
import { isFileState, isProjectName, MAX_FILES, type FileFacts, type FileState } from './queue/record.js'
import { globbedPath, realPath } from './remote/shape.js'

/** The name of the test file `id` under the vitest root `root`, or null when it cannot be written. */
export function fileName(root: unknown, id: unknown): string | null {
  if (typeof root !== 'string' || !isAbsolute(root)) return null
  if (typeof id !== 'string' || !isAbsolute(id)) return null
  const name = relative(realPath(root), globbedPath(id)).split(sep).join('/')
  return isProjectName(name) ? name : null
}

/** A test file of a run's start (a spec: `taskId`) or end (a test module: `id`), as vitest gives it. */
interface FileOf {
  moduleId?: unknown
  project?: { name?: unknown }
  taskId?: unknown
  id?: unknown
}

/** A spec and its module share this key: vitest's task id (it differs for the runtime and the
 *  typecheck spec of one file in one project), the project and the file. The file too: two paths
 *  can have one task id (a hash collision). */
function keyOf(f: FileOf): string {
  const id = typeof f.taskId === 'string' ? f.taskId : typeof f.id === 'string' ? f.id : ''
  return `${id}\0${typeof f.project?.name === 'string' ? f.project.name : ''}\0${String(f.moduleId)}`
}

/** What one run's end says about its files: their states by name (null: unknown), and the errors. */
export interface RunFiles {
  files: Map<string, FileState> | null
  errorNames: string[]
  errorMore: number
}

/** Two states of one file: the same state, or `mixed`. */
const fold = (a: FileState | undefined, b: FileState): FileState => (a === undefined || a === b ? b : 'mixed')

/**
 * One run's files, from its end: `specs` are the files it started with (undefined: not known),
 * `modules` vitest's test modules at its end (undefined: not given), `errors` its unhandled errors.
 * COMPLETE OR ABSENT: `files` is null unless every spec has a module, every module can be named and
 * has a state vitest gives, and there are at most MAX_FILES names.
 */
export function runFilesOf(root: unknown, specs: readonly FileOf[] | undefined, modules: readonly unknown[] | undefined, errors: readonly unknown[]): RunFiles {
  let complete = specs !== undefined && modules !== undefined
  const files = new Map<string, FileState>()
  /** Every module of the run that can be named: what an error may name. */
  const named = new Set<string>()
  /** The distinct module objects of each key: one module covers one spec. */
  const seen = new Map<string, Set<unknown>>()
  for (const m of modules ?? []) {
    const mm = (m ?? {}) as FileOf & { state?: unknown }
    const key = keyOf(mm)
    let objs = seen.get(key)
    if (objs === undefined) seen.set(key, (objs = new Set()))
    objs.add(m)
    const name = fileName(root, mm.moduleId)
    if (name !== null) named.add(name)
    let state: unknown
    try {
      state = typeof mm.state === 'function' ? (mm.state as () => unknown).call(m) : undefined
    } catch {
      state = undefined
    }
    if (name === null || !isFileState(state) || state === 'mixed') {
      complete = false
      continue
    }
    files.set(name, fold(files.get(name), state))
  }
  // COVERAGE COUNTS PER KEY: two specs with one key (a task id collision: the runtime and the
  // typecheck spec of one file can hash alike) need two distinct modules, never one module twice
  const wanted = new Map<string, number>()
  for (const s of specs ?? []) {
    const key = keyOf(s)
    wanted.set(key, (wanted.get(key) ?? 0) + 1)
  }
  for (const [key, n] of wanted) if ((seen.get(key)?.size ?? 0) < n) complete = false
  if (files.size > MAX_FILES) complete = false
  const errorNames = new Set<string>()
  let errorMore = 0
  for (const e of errors) {
    const path = e !== null && typeof e === 'object' ? (e as { VITEST_TEST_PATH?: unknown }).VITEST_TEST_PATH : undefined
    const name = fileName(root, path)
    if (name !== null && named.has(name)) errorNames.add(name)
    else errorMore += 1
  }
  return { files: complete ? files : null, errorNames: [...errorNames], errorMore }
}

/** A config's `key.flag` is on (a config, or a read of it, that throws counts as on). */
function on(config: unknown, key: string, flag: string): boolean {
  try {
    const part = config !== null && typeof config === 'object' ? (config as Record<string, unknown>)[key] : undefined
    return part !== null && typeof part === 'object' && (part as Record<string, unknown>)[flag] === true
  } catch {
    return true
  }
}

/**
 * PLACEHOLDER MODULES: under `experimental.preParse` vitest registers the modules it parsed before
 * the globalSetup, and browser mode registers its files before the page opens, so a run that never
 * reached a worker still ends with them (`pending`, `queued`). Then no end tells a file that ran from
 * one that did not, and the run's files are unknown. True when the vitest config (`config`), any of
 * its projects or the project of any spec has either on; a config that cannot be read counts as on.
 */
export function placeholderModules(config: unknown, projects: unknown, specs: readonly unknown[] | undefined): boolean {
  const configs: unknown[] = [config]
  try {
    if (Array.isArray(projects)) for (const p of projects) configs.push((p as { config?: unknown } | null)?.config)
    for (const s of specs ?? []) configs.push((s as { project?: { config?: unknown } } | null)?.project?.config)
  } catch {
    return true
  }
  return configs.some((c) => on(c, 'experimental', 'preParse') || on(c, 'browser', 'enabled'))
}

/** The files of the runs that ended while one slot was held: what its row says (FileFacts). */
export class HoldFiles {
  private readonly files = new Map<string, FileState>()
  private unknown = false
  private readonly errorNames = new Set<string>()
  private errorMore = 0
  private ended = false

  add(run: RunFiles): void {
    this.ended = true
    if (run.files === null) this.unknown = true
    else for (const [name, state] of run.files) this.files.set(name, fold(this.files.get(name), state))
    for (const n of run.errorNames) this.errorNames.add(n)
    this.errorMore += run.errorMore
  }

  /** The row's facts; undefined when no run ended under the slot. The cut is the row's (runFacts). */
  facts(): FileFacts | undefined {
    if (!this.ended) return undefined
    return {
      ...(this.unknown ? {} : { files: Object.fromEntries(this.files) }),
      ...(this.errorNames.size > 0 ? { errorFiles: [...this.errorNames].sort() } : {}),
      ...(this.errorMore > 0 ? { errorFilesMore: this.errorMore } : {}),
    }
  }
}
