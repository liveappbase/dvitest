// THE MODULE NET: after a run on a target, which modules did it load from outside its tree?
//
// The send check proves what is SENT; it cannot see what a test reaches by a path that leaves the
// tree (`import '../../shared/helper.mjs'`, a setupFiles entry above the root). On the target such
// a path reaches whatever the target has at that place: an older copy, another project's file. So
// the target's MAIN process, when vitest closes (after the global teardown, which can import too),
// lists every module vite transformed for it (`listModules`: every vite server of the run, every
// environment's module graph, each server's config file and the config file's own imports as vite
// reports them (`configFileDependencies`: the bundle loader lists what it bundles; the native loader
// lists only the config's STATIC RELATIVE imports, so a native config's dynamic import, or its
// absolute or URL import, is node's own loading, the class below; and it leaves the config file
// itself out: the shape keeps a config from outside the tree here before anything is sent, and the
// net lists each config file too); never the workers, so a worker that crashed or was killed cannot
// hide a module), by REAL path on the target, and the list comes home in the result tar (`modules`),
// with THIS RUN's id (DVITEST_RUN): a list from another run, left in a reused run folder, is not this
// run's, and the result is not whole (result.ts). It is judged HERE
// (`moduleProblem`): a module whose real path is outside the target's top, has no `node_modules`
// part, is not inside vitest's or dvitest's own code folder, and is not in the run's own TMPDIR (a
// fresh folder beside the tree, script.ts: a module a test made there during the run; never the
// target's temp folder as a whole, which holds files from before the run) makes the run RED. The line names
// up to three paths RELATIVE to the top (no absolute path in the line or the journal) and says what
// to do. A result with no list is not whole, and is RED too (result.ts).
//
// WHAT IT DOES NOT SEE: a module vite does not transform (an EXTERNALIZED one: vitest externalizes
// node_modules, and a config can externalize more), node's own `require`/`import` of a dependency,
// and every plain file read (`fs.readFileSync('../../x')`). Those are the gaps the README names.
import { realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TMP_NAME } from './script.js'

/** What a target lists: the real paths of the modules it loaded, and its own code folders. */
export interface ModuleList {
  /** The run that wrote it (DVITEST_RUN on the target). */
  run: string
  modules: string[]
  own: string[]
}

const real = (p: string): string => {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

interface GraphLike {
  idToModuleMap?: Map<string, { file?: string | null }>
}
interface ServerLike {
  moduleGraph?: GraphLike
  environments?: Record<string, { moduleGraph?: GraphLike }>
  /** The config file and every file it imports (vite bundles the config: no graph holds them). */
  config?: { configFile?: string; configFileDependencies?: readonly string[] }
}
interface VitestModules {
  vite?: ServerLike
  projects?: { vite?: ServerLike }[]
  config?: { root?: string }
}

/** The modules every vite server of the run transformed, by real path, and the own folders. */
export function listModules(vitest: VitestModules): ModuleList {
  const servers = [vitest.vite, ...(vitest.projects ?? []).map((p) => p.vite)].filter((s): s is ServerLike => s !== undefined)
  const files = new Set<string>()
  for (const s of servers) {
    const graphs = [s.moduleGraph, ...Object.values(s.environments ?? {}).map((e) => e.moduleGraph)]
    for (const g of graphs) for (const m of g?.idToModuleMap?.values() ?? []) if (typeof m.file === 'string' && isAbsolute(m.file)) files.add(m.file)
    for (const f of [s.config?.configFile, ...(s.config?.configFileDependencies ?? [])]) if (typeof f === 'string' && isAbsolute(f)) files.add(f)
  }
  const own = [real(fileURLToPath(new URL('..', import.meta.url)))]
  try {
    own.push(real(dirname(createRequire(join(vitest.config?.root ?? process.cwd(), 'x.js')).resolve('vitest/package.json'))))
  } catch {
    // no vitest to resolve from the root: its modules have a node_modules part anyway
  }
  return { run: process.env.DVITEST_RUN ?? '', modules: [...new Set([...files].map(real))].sort(), own }
}

/** Write the list to `path` (on the target). */
export function writeModules(vitest: VitestModules, path: string): void {
  writeFileSync(path, JSON.stringify(listModules(vitest)))
}

/** The list a target sent, or null when it is not one. */
export function parseModules(text: string): ModuleList | null {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return null
  }
  const strings = (x: unknown): x is string[] => Array.isArray(x) && x.every((s) => typeof s === 'string')
  if (v === null || typeof v !== 'object') return null
  const { run, modules, own } = v as Record<string, unknown>
  return strings(modules) && strings(own) ? { run: typeof run === 'string' ? run : '', modules, own } : null
}

const inside = (p: string, dir: string): boolean => {
  const rel = relative(dir, p)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** Why the run must be RED for the modules it loaded on the target (whose top is `top`), or null. */
export function moduleProblem(top: string, list: Pick<ModuleList, 'modules' | 'own'>): string | null {
  // the run's own TMPDIR, beside the tree (script.ts): what a test makes there during the run
  const tmp = join(dirname(top), TMP_NAME)
  const out = list.modules.filter((m) => !inside(m, top) && !inside(m, tmp) && !m.split(/[\\/]/).includes('node_modules') && !list.own.some((o) => inside(m, o)))
  if (out.length === 0) return null
  const shown = out.slice(0, 3).map((m) => relative(top, m).split(sep).join('/'))
  const more = out.length > 3 ? ` and ${out.length - 3} more` : ''
  return `the run loaded a module from outside the tree on the target: ${shown.join(', ')}${more}. The target has its own file at that place, or none. Move the file into the repository, or run here with DVITEST_LOCAL=1`
}
