// What comes back from a target: its stdout carries ONE tar of the run's result folder, and nothing
// else (the target's own output goes to stderr). The folder holds `rc` (the exit code of vitest on
// the target), `top` (the target's root of the tree), `blob/<run id>.json` (vitest's blob report) and
// `modules` (modules.ts).
//
// THIS RUN'S RESULT ONLY: a run folder may be reused (a transport that runs in its mirror), and
// nothing in it is deleted. So the report is named after the run (any other name in `blob/` is
// another run's, and is not read), and the module list must carry the run's id: a list from another
// run is not whole.
//
// THE TAR IS READ HERE, not by a tar program, AND IT IS UNTRUSTED: only plain files named `rc`, `top`,
// `modules` and `blob/<name>` are taken, so what a target sends can never write outside the folder it
// is read into; and a tar with an entry that could reach outside it (a `..` part, a leading `/`, a
// link, a device or FIFO, an entry over MAX_ENTRY_BYTES, more than MAX_ENTRIES entries, an entry cut
// off, no end-of-archive block) is refused whole, and supplies nothing: not a mark either (run.ts). A target with a wrap line builds the run's tar INSIDE the wrap and its script
// sends it as `run.tar` in its own tar (script.ts): from that inner tar only the report and the module
// list are taken, never `rc`, `top` or a mark.
//
// A RESULT THAT IS NOT WHOLE IS NEVER GREEN: no report, a report that does not parse, a report of
// another vitest version, or no exit code each makes the result unusable, and the caller turns
// that into a RED run that names the target.
//
// THE FILES. The report lists the test files the target ran (each with its project); after the
// paths are rewritten they are compared with the files vitest resolved here (`fileSetProblem`): a
// file missing on either side makes the run RED, so the verdict always covers the files it would
// cover here (a config that picks files from a variable the target does not get, a link the target
// does not have). A report that does not list its files is not whole.
//
// THE PATHS. The report names the target's paths; each is rewritten to the local root, so the
// local reporters print the same paths as a local run. Both roots are written as JSON string
// content before they are replaced, so a path with a `"` or a backslash stays valid JSON.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { parseModules, type ModuleList } from './modules.js'
import { globbedPath, realPath } from './shape.js'

/** A test file of a run: its project's name ('' for the root project) and its path. */
export interface RanFile {
  project: string
  file: string
}

/** `top`: the target's root of the tree; `modules`: what the run loaded there (modules.ts). */
export type Result = { ok: true; blobDir: string; rc: number; files: RanFile[]; top: string; modules: ModuleList } | { ok: false; why: string }

const BLOB_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function octal(buf: Buffer, off: number, len: number): number {
  const s = buf.toString('latin1', off, off + len).replace(/\0.*$/s, '').trim()
  return s === '' ? 0 : Number.parseInt(s, 8)
}

function str(buf: Buffer, off: number, len: number): string {
  return buf.toString('utf8', off, off + len).replace(/\0.*$/s, '')
}

/** A result tar's bounds: an entry's size, and the entries of one tar. */
export const MAX_ENTRY_BYTES = 256 * 1024 * 1024
export const MAX_ENTRIES = 4096
const PLAIN = new Set(['0', '\0'])
// a PAX header, a GNU long name, a global header, a folder: no file of their own
const META = new Set(['x', 'L', 'g', '5'])

/** Why a result tar is refused (an entry that could reach outside the folder it is read into, or one
 *  over a bound), or null. */
export function tarProblem(tar: Buffer): string | null {
  let off = 0
  let n = 0
  let longName: string | null = null
  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512)
    // THE END is TWO zero blocks: one alone is an archive cut off there
    if (h.every((b) => b === 0)) {
      const next = tar.subarray(off + 512, off + 1024)
      return next.length === 512 && next.every((b) => b === 0) ? null : 'the archive has no end'
    }
    if (++n > MAX_ENTRIES) return `more than ${MAX_ENTRIES} entries`
    const size = octal(h, 124, 12)
    if (!Number.isFinite(size) || size < 0) return 'an entry with no size'
    const type = String.fromCharCode(h[156]!)
    const prefix = str(h, 345, 155)
    const name = longName ?? (prefix === '' ? str(h, 0, 100) : `${prefix}/${str(h, 0, 100)}`)
    longName = null
    if (size > MAX_ENTRY_BYTES) return `an entry over ${MAX_ENTRY_BYTES / 1024 / 1024} MiB (${name})`
    if (off + 512 + size > tar.length) return `an entry cut off (${name})`
    const body = tar.subarray(off + 512, off + 512 + size)
    off += 512 + Math.ceil(size / 512) * 512
    if (type === 'x') {
      const m = /\d+ path=([^\n]*)\n/.exec(body.toString('utf8'))
      if (m) longName = m[1]!
      continue
    }
    if (type === 'L') {
      longName = body.toString('utf8').replace(/\0.*$/s, '')
      continue
    }
    if (name.startsWith('/') || name.split('/').includes('..')) return `an entry outside the result folder (${name})`
    if (!PLAIN.has(type) && !META.has(type)) return `an entry that is not a plain file (${name})`
  }
  // whole entries, then no end-of-archive block: cut off (nothing at all is no entry, not a cut)
  return tar.length === 0 ? null : 'the archive has no end'
}

/** The files of a result: its own tar's, and from the run's own tar (`run.tar`, built inside a wrap
 *  line) only the report and the module list. A string: why the result is refused. */
export function resultFiles(tar: Buffer): Map<string, Buffer> | string {
  const bad = tarProblem(tar)
  if (bad !== null) return bad
  const files = untar(tar)
  const inner = files.get('run.tar')
  if (inner === undefined) return files
  files.delete('run.tar')
  const why = tarProblem(inner)
  if (why !== null) return `in the run's own tar, ${why}`
  for (const [name, body] of untar(inner)) if (name === 'modules' || name.startsWith('blob/')) files.set(name, body)
  return files
}

/** The plain files of a ustar archive, by name (a leading `./` dropped). */
export function untar(tar: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>()
  let off = 0
  let longName: string | null = null
  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512)
    if (h.every((b) => b === 0)) break
    const size = octal(h, 124, 12)
    if (!Number.isFinite(size) || size < 0) break
    const type = String.fromCharCode(h[156]!)
    const prefix = str(h, 345, 155)
    let name = longName ?? (prefix === '' ? str(h, 0, 100) : `${prefix}/${str(h, 0, 100)}`)
    longName = null
    const body = tar.subarray(off + 512, off + 512 + size)
    off += 512 + Math.ceil(size / 512) * 512
    if (type === 'x') {
      const m = /\d+ path=([^\n]*)\n/.exec(body.toString('utf8'))
      if (m) longName = m[1]!
      continue
    }
    if (type === 'L') {
      longName = body.toString('utf8').replace(/\0.*$/s, '')
      continue
    }
    if (type !== '0' && type !== '\0') continue
    name = name.replace(/^(\.\/)+/, '')
    files.set(name, Buffer.from(body))
  }
  return files
}

/** The vitest version a blob was written by, or null when it is not a blob. */
export function blobVersion(text: string): string | null {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return null
  }
  if (!Array.isArray(v) || !Array.isArray(v[0])) return null
  const at = Number(v[0][0])
  const version = Number.isInteger(at) ? v[at] : undefined
  return typeof version === 'string' && /^\d+\.\d+\.\d+/.test(version) ? version : null
}

/** The test files a blob report lists (vitest writes it with `flatted`: every object and string is
 *  an index into the top array), or null when it lists none the way vitest 5 writes them. */
export function blobFiles(text: string): RanFile[] | null {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return null
  }
  if (!Array.isArray(v) || !Array.isArray(v[0])) return null
  const top = v
  const at = (x: unknown): unknown => (typeof x === 'string' && /^\d+$/.test(x) ? top[Number(x)] : undefined)
  const files = at(v[0][1])
  if (!Array.isArray(files)) return null
  const out: RanFile[] = []
  for (const ref of files) {
    const f = at(ref) as Record<string, unknown> | undefined
    if (f === null || typeof f !== 'object') return null
    const file = at(f.filepath)
    const project = f.projectName === undefined ? '' : at(f.projectName)
    if (typeof file !== 'string' || typeof project !== 'string') return null
    out.push({ project, file })
  }
  return out
}

const few = (xs: readonly string[]) => (xs.length <= 3 ? xs.join(', ') : `${xs.slice(0, 3).join(', ')} and ${xs.length - 3} more`)

/** Why the test files the target ran (`there`) are not the files resolved here (`here`), or null.
 *  A file is its project and its path from the top as vitest globbed it (`globbedPath`). */
export function fileSetProblem(top: string, here: readonly RanFile[], there: readonly RanFile[]): string | null {
  const root = realPath(top)
  const key = (f: RanFile) => `${f.project}\0${relative(root, globbedPath(f.file)).split(sep).join('/')}`
  const show = (k: string) => {
    const [project, rel] = k.split('\0') as [string, string]
    return project === '' ? rel : `${rel} (project ${project})`
  }
  const a = new Set(here.map(key))
  const b = new Set(there.map(key))
  const onlyHere = [...a].filter((k) => !b.has(k)).sort().map(show)
  const onlyThere = [...b].filter((k) => !a.has(k)).sort().map(show)
  if (onlyHere.length === 0 && onlyThere.length === 0) return null
  const lists = [onlyHere.length > 0 ? `here only: ${few(onlyHere)}` : '', onlyThere.length > 0 ? `there only: ${few(onlyThere)}` : ''].filter(Boolean).join('; ')
  return `the target ran other test files than here (${lists}). A config that picks its files from a variable the target does not get does this: list the variable in env, or run here with DVITEST_LOCAL=1`
}

/** A string as the content of a JSON string (no quotes around it). */
const asJson = (s: string): string => JSON.stringify(s).slice(1, -1)

/** Read the result tar into `into`; the report goes to `into/blob`, paths rewritten. */
export function readResult(tar: Buffer, into: string, localVersion: string, localTop: string, run: string): Result {
  const files = resultFiles(tar)
  if (typeof files === 'string') return { ok: false, why: `the result is refused: ${files}` }
  const blobs = [...files].filter(([n]) => n === `blob/${run}.json` && BLOB_NAME.test(n.slice(5)))
  if (blobs.length === 0) return { ok: false, why: 'no test report came back' }
  const rcText = files.get('rc')?.toString('utf8').trim()
  if (rcText === undefined || !/^\d+$/.test(rcText)) return { ok: false, why: 'no exit code came back' }
  const targetTop = files.get('top')?.toString('utf8').trim()
  if (targetTop === undefined || !targetTop.startsWith('/')) return { ok: false, why: 'the target did not say where its tree was' }
  const blobDir = join(into, 'blob')
  mkdirSync(blobDir, { recursive: true, mode: 0o700 })
  const ran: RanFile[] = []
  for (const [name, body] of blobs) {
    let text = body.toString('utf8')
    const version = blobVersion(text)
    if (version === null) return { ok: false, why: `the test report ${name.slice(5)} does not parse` }
    if (version !== localVersion) return { ok: false, why: `the test report is from vitest ${version}, and this vitest is ${localVersion}` }
    // the report is JSON: each root is matched and written as JSON string content (a `"` or a
    // backslash in a path is escaped there)
    if (targetTop !== localTop) text = text.split(asJson(targetTop)).join(asJson(localTop))
    const files = blobFiles(text)
    if (files === null) return { ok: false, why: `the test report ${name.slice(5)} does not list its test files` }
    ran.push(...files)
    writeFileSync(join(blobDir, name.slice(5)), text)
  }
  const modules = parseModules(files.get('modules')?.toString('utf8') ?? '')
  if (modules === null) return { ok: false, why: 'the target did not list the modules the run loaded' }
  if (modules.run !== run) return { ok: false, why: 'the module list is from another run (a run folder the target reused), and this run wrote none' }
  return { ok: true, blobDir, rc: Number(rcText), files: ran, top: targetTop, modules }
}
