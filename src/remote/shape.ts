// THE SUPPORTED SHAPE: v1 sends a run to a target only when ALL of these hold, checked in ONE place
// at the start of a remote run, before anything is packed, probed or pushed. Anything else stays
// here, with one line that names the FIRST item that failed (and a journal row with no path and no
// value). Each item is a class of run whose result on a target could differ from the result here,
// or whose history could carry what the scan never read; v1 narrows to the shape it can prove,
// instead of patching each member of a class.
//
// (a) HISTORY: a full clone: not shallow, not partial, no grafts file, no replace refs
//     (store.ts `historyProblem`).
// (b) TREE: no path with a `filter` attribute other than `lfs`, and no nested repository or
//     submodule git does not ignore (their files could be neither scanned nor sent as listed).
// (c) SPECS: every test file vitest resolved here is in the list that is sent: a file git ignores,
//     or one outside the git work tree, would run here and not there. A spec is read on the path
//     vitest GLOBBED, part by part (`specPath`): every LINK on it (the file itself, or a folder) must
//     be sent and keep to THE LINK RULE below, and the file it reaches must be sent too.
// (h) LINKS, checked right after (c): every sent link, on a test file's path or not, keeps to THE
//     LINK RULE. A test that imports or reads a file through a link that breaks it would reach, on
//     the target, whatever the target has at that place (or nothing).
//
// THE LINK RULE (`linkProblem`, one construction for (c) and (h)). A sent link is allowed only when
// ALL hold: (1) neither its path nor its text holds a backslash; (2) its text is relative; (3) its
// text, joined to the link's own folder and normalised BY TEXT ALONE (no file system), stays inside
// the tree; (4) every place that text walks through is on the target: a folder that holds a sent
// file, or, at its end only, a sent file (decided from the send list, not the file system); (5)
// none of those places, and no folder of the link's own path, is itself a link here. With (5) the
// kernel's reading of the link (each part, links followed) and the text's reading (vitest and node
// collapse `..` by text) are the same path, and with (3) and (4) that path is on the target. So
// a chain of links, a link through another link, and a detour through a folder that is not sent
// all stay here: v1 sends only the shape it can prove.
// (i) CONFIG: every config file vitest resolved (the root's, each project's, an inline project's
//     `extends` file, a container's) is inside the tree and sent. The target loads the config by the
//     same path: one outside the tree, or one git ignores, would be the target's own file there, or
//     none. Each is read on the path vitest resolved with `specPath`, as (c) reads a test file: a
//     link git ignores is not sent, even when the file it points to is, and vite's default lookup
//     may find it before a config the target has. A RELATIVE `--config` value is the exception:
//     vitest resolves it to its real path (links followed) first, so a link on it is not seen here;
//     on the target that path is then missing, and the config load fails (the run fails loud). vite's native config loader leaves the config file itself out of the module net's list,
//     so the wall is here, before anything is sent, not in the net.
// (j) PACKAGES: no `node_modules/<pkg>` or `node_modules/@scope/<pkg>` entry in the tree (at the top,
//     or in a folder that holds a sent file) is a link whose REAL path is outside the top and has no
//     `node_modules` part (a `file:` or `link:` dependency), dvitest's own folder excepted. vite
//     externalizes every bare import, so the module net never sees such a package, from a config or
//     from a test; on the target the install makes its own. A link inside the tree (a workspace
//     package) and a link into a node_modules folder (pnpm's store) go. ALSO what the SENT manifests
//     and lockfiles declare (`declaredPackages`): a dependency on a folder outside the tree, by
//     THE LOCAL-SPEC GRAMMAR (`localPath`: the package managers' own, `file:`, `link:`, `portal:`,
//     `exec:`, `git+file:`, or a bare path such as `../x` or `~/x`), which an install may COPY
//     (pnpm's `file:`, yarn 1, npm --install-links) or link deep in pnpm's store, leaving no link
//     at the top to see. And no sent file can change what the install resolves by CODE
//     (`installCode`: a pnpmfile, a setting that loads one, a pnpm config-dependency plugin, yarn's
//     `packageExtensions` or `plugins`): code cannot be read for the dependency it adds.
//     THE LOCKFILE CLOSES THE CLASS (`unlockedManifests`): a sent manifest that declares a
//     dependency keeps the run here unless a lockfile these readers read is sent for it. A manifest
//     can name a folder by a grammar with no end (`workspace:../x`, a catalog, a path yarn 1 takes
//     as a folder); the lockfile is the package manager's own output, each local package written in
//     its standard form. The manifest readers stay, as the more specific line. yarn 1 does not
//     check a workspace member against yarn.lock, even with `--frozen-lockfile`, so a yarn 1
//     lockfile must also HOLD each dependency of the root and its members (`yarn1Missing`). And no
//     WORKSPACE MEMBER is outside the tree (an importer, a `packages` or `workspaces` entry): the
//     install runs its scripts, though nothing depends on it.
// (d) SSH: every target's own ssh words are inside the allowlist (config.ts; also refused when the
//     config loads).
// (e) SELECTION: no file selection made from this checkout's state (`--changed`, `--last-failed`,
//     `vitest related`): the target's tree is clean at the snapshot and has no results cache.
// (f) FOLDERS: no content folder (the stage, the history store, the known strings, the temp
//     folder) is the queue folder or inside it: the queue folder may be shared on purpose.
// (g) allowOnly, checked after (d): no project resolved an allowOnly other than the root's. The
//     target gets the root's value on its command line (script.ts), and vitest gives it to every
//     project there.
//
// THE TREE CHECK on the target (script.ts) skips node_modules at any depth only in its walk for
// files that were NOT sent: a TRACKED file under node_modules is still compared (missing, changed),
// but the install, which runs after the check, may change it there.
//
// The merge base being an ancestor of the remote sha by real parents is checked in the store, as a
// guard behind (a) (sendcheck.ts).
//
// WHAT THE SHAPE DOES NOT CLOSE (README, "The supported shape"), both directions: an environment
// variable set on one side only that changes which tests run (the same files run; a test skips on
// one side), and a file read outside the tree by a plain path (fs reads, an externalized require).
// A MODULE vite transforms from outside the tree is caught after the run (modules.ts).
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, posix, relative, sep } from 'node:path'
import { sshWordProblem } from './config.js'

/** The real path of `p`: of its nearest folder that exists, with the rest joined on (a folder made
 *  later compares as it will be). */
export function realPath(p: string): string {
  let at = p
  const rest: string[] = []
  while (!existsSync(at)) {
    const up = dirname(at)
    if (up === at) return p
    rest.unshift(basename(at))
    at = up
  }
  try {
    return join(realpathSync(at), ...rest)
  } catch {
    return p
  }
}

/** The path of a test file AS VITEST GLOBBED IT: its folders resolved (the same tree reached by
 *  another spelling compares equal), its last part as it is (a link is the link, not its target). */
export const globbedPath = (p: string): string => join(realPath(dirname(p)), basename(p))

/** Why a sent link breaks THE LINK RULE (the header), in the words of the line. */
export type LinkWhy = 'a backslash' | 'absolute' | 'leaves the tree' | 'reaches what is not sent' | 'through another link'

/** Where a test file's path leads in the tree at `top` (a real path):
 *  - `in`: to `rel`, every link on the way sent and keeping to the link rule;
 *  `spelled` is the path as vitest globbed it, from the top (no link followed);
 *  - `outside`: the path is not under the tree at all;
 *  - `link`: through `link` (relative to the top), a link that is not sent, or that breaks the link
 *    rule (`why`). */
export type SpecPath = { kind: 'outside' } | ({ kind: 'in'; rel: string } | { kind: 'link'; link: string; why: 'not sent' | LinkWhy }) & { spelled: string }

const sentFolders = new WeakMap<ReadonlySet<string>, Set<string>>()
/** Every folder that holds a sent file, at any depth (relative to the top). */
function foldersOf(sent: ReadonlySet<string>): Set<string> {
  let out = sentFolders.get(sent)
  if (out === undefined) {
    out = new Set()
    for (const s of sent) for (let at = s.lastIndexOf('/'); at > 0; at = s.lastIndexOf('/', at - 1)) out.add(s.slice(0, at))
    sentFolders.set(sent, out)
  }
  return out
}

/** Is `rel` (relative to `top`) a link here? A path that is not there is not. */
const linkAt = (top: string, rel: string): boolean => {
  try {
    return lstatSync(join(top, rel)).isSymbolicLink()
  } catch {
    return false
  }
}

/** THE LINK RULE (the header) for the sent link at `rel` (relative to `top`) whose text is `text`:
 *  null when it keeps to it, else the first rule it breaks. */
export function linkProblem(top: string, rel: string, text: string, sent: ReadonlySet<string>): LinkWhy | null {
  if (rel.includes('\\') || text.includes('\\')) return 'a backslash'
  if (posix.isAbsolute(text)) return 'absolute'
  const own = posix.dirname(rel) === '.' ? [] : posix.dirname(rel).split('/')
  const lexical = posix.normalize(posix.join(...own, text))
  if (lexical === '..' || lexical.startsWith('../')) return 'leaves the tree'
  const folders = foldersOf(sent)
  // the walk of the text from the link's own folder, by text: each place it stands on
  const at = [...own]
  for (let i = 1; i <= own.length; i++) if (linkAt(top, own.slice(0, i).join('/'))) return 'through another link'
  const parts = text.split('/').filter((p) => p !== '' && p !== '.')
  for (let k = 0; k < parts.length; k++) {
    if (parts[k] === '..') {
      at.pop()
      continue
    }
    at.push(parts[k]!)
    const p = at.join('/')
    if (linkAt(top, p)) return 'through another link'
    if (!folders.has(p) && !(k === parts.length - 1 && sent.has(p))) return 'reaches what is not sent'
  }
  return null
}

/** Every path of `files` (relative to `top`) that is a link there, with its text. */
export function sentLinks(top: string, files: readonly string[]): Map<string, string> {
  const out = new Map<string, string>()
  for (const f of files) {
    if (!linkAt(top, f)) continue
    try {
      out.set(f, readlinkSync(join(top, f)))
    } catch {
      // gone since: no link
    }
  }
  return out
}

/** The staged paths whose link differs from the one the shape check read (`checked`): a link
 *  that is not one there, one there that was not one, or another text. */
export function linksMoved(checked: ReadonlyMap<string, string>, dir: string, files: readonly string[]): string[] {
  const staged = sentLinks(dir, files)
  const out: string[] = []
  for (const f of files) if (checked.get(f) !== staged.get(f)) out.push(f)
  return out
}

/** Read `p` (a test file's absolute path as vitest globbed it) part by part from the tree at `top`
 *  (a real path): the folder above it that IS the top (by real path; the first from the root, so a
 *  link inside the tree to the top is still a link), then every part below it, by text; a link on
 *  the way must be sent (`links`: the sent links and their texts) and keep to the link rule, and is
 *  replaced by the place its text reaches. */
export function specPath(top: string, p: string, sent: ReadonlySet<string>, links: ReadonlyMap<string, string>, real: (p: string) => string = realPath): SpecPath {
  const parts = p.split('/').filter(Boolean)
  let i = 0
  const root = isAbsolute(p) ? '/' : ''
  for (; i < parts.length; i++) if (real(join(root, ...parts.slice(0, i))) === top) break
  if (i >= parts.length) return { kind: 'outside' }
  const rest = parts.slice(i)
  const spelled = rest.join('/')
  let at: string[] = []
  for (const c of rest) {
    if (c === '.') continue
    if (c === '..') {
      if (at.length === 0) return { kind: 'outside' }
      at.pop()
      continue
    }
    at.push(c)
    const sub = at.join('/')
    if (!linkAt(top, sub)) continue
    const text = links.get(sub)
    if (text === undefined) return { kind: 'link', link: sub, why: 'not sent', spelled }
    const why = linkProblem(top, sub, text, sent)
    if (why !== null) return { kind: 'link', link: sub, why, spelled }
    const lexical = posix.normalize(posix.join(...at.slice(0, -1), text))
    at = lexical === '.' ? [] : lexical.split('/')
  }
  return { kind: 'in', rel: at.join('/'), spelled }
}

const within = (p: string, dir: string): boolean => {
  const rel = relative(dir, p)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** (j): every `node_modules/<pkg>` and `node_modules/@scope/<pkg>` entry at the top of the tree at
 *  `top` (a real path) or in a folder that holds a sent file, that is a link whose real path is
 *  outside the top, has no `node_modules` part, and is not inside an `own` folder: their paths from
 *  the top, sorted. A dangling link reaches nothing here, and is not named. */
export function linkedPackages(top: string, sent: readonly string[], own: readonly string[]): string[] {
  const out: string[] = []
  const look = (rel: string) => {
    let st
    try {
      st = lstatSync(join(top, rel))
    } catch {
      return
    }
    if (!st.isSymbolicLink()) return
    let r: string
    try {
      r = realpathSync(join(top, rel))
    } catch {
      return
    }
    if (!within(r, top) && !r.split(sep).includes('node_modules') && !own.some((o) => within(r, o))) out.push(rel)
  }
  for (const f of ['', ...foldersOf(new Set(sent))]) {
    const nm = f === '' ? 'node_modules' : `${f}/node_modules`
    let names: string[]
    try {
      names = readdirSync(join(top, nm))
    } catch {
      continue
    }
    for (const n of names) {
      const rel = `${nm}/${n}`
      if (n.startsWith('@') && !linkAt(top, rel)) {
        let scoped: string[] = []
        try {
          scoped = readdirSync(join(top, rel))
        } catch {
          // not a folder
        }
        for (const m of scoped) look(`${rel}/${m}`)
      } else look(rel)
    }
  }
  return out.sort()
}

/** A dependency declared on a folder outside the tree: the package, its spec, the sent file that says so. */
export interface Declared {
  name: string
  spec: string
  file: string
}

// THE LOCAL-SPEC GRAMMAR, as the package managers read a spec: a protocol that names a path here
// (`file:`, `link:`, `portal:`, yarn's `exec:`, `git+file:`), or a BARE spec that starts with `.`,
// `/` or `~/`, or a drive letter (npm-package-arg's and pnpm's file spec; yarn 1 reads `./`, `../`
// and an absolute path as one too). One construction for the manifests, every lockfile and
// pnpm-workspace.yaml.
const PROTOCOL = /^(?:file|link|portal|exec):(.*)$/s
const GIT_FILE = /^git\+file:([^#]*)/
const BARE = /^(?:\.|~\/|\/|[a-zA-Z]:)/

/** The path the dependency spec `spec` names here, as written (relative to the file that declares
 *  it, `~/` the home folder), or null when it is not a local spec (a registry range, `npm:`, a git or
 *  https url, `workspace:`, a tag). */
export function localPath(spec: string): string | null {
  const m = PROTOCOL.exec(spec)
  if (m !== null) return m[1]!
  const g = GIT_FILE.exec(spec)
  if (g !== null) return g[1]!
  return BARE.test(spec) ? spec : null
}

const FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const

/** Does the local path `p` (`localPath`), read from `from` (a folder relative to `top`), reach
 *  outside the tree at `top`? By text, or by real path (a folder inside by text may be a link out).
 *  `~` is the home folder; a drive letter, or a home folder that cannot be read, is outside. */
function outsideOf(top: string, from: string, p: string): boolean {
  if (/^[a-zA-Z]:/.test(p)) return true
  let path = p.startsWith('//') ? p.replace(/^\/\/[^/]*/, '') : p
  if (path === '~' || path.startsWith('~/')) {
    let home: string
    try {
      home = homedir()
    } catch {
      return true
    }
    if (home === '') return true
    path = posix.join(home.split(sep).join('/'), path.slice(1))
  }
  const abs = posix.isAbsolute(path) ? path : posix.join(top.split(sep).join('/'), from, path)
  const lexical = posix.normalize(abs)
  return !within(lexical, top) || !within(realPath(lexical), top)
}

/** The package name of a key that names one: `name`, `name@range`, `@scope/name@spec`, or an
 *  override path `a>b` (its last package). */
const nameOf = (k: string): string => (k.split('>').pop() ?? k).replace(/(.)@.*$/s, '$1')

/** The `key: value` lines of a YAML file as pnpm writes it (block maps, one key a line; a flow map
 *  `{a: b, c: d}` as a value): each scalar with the keys above it. List items are not read. */
function yamlScalars(text: string): { keys: string[]; value: string }[] {
  const out: { keys: string[]; value: string }[] = []
  const stack: { indent: number; key: string }[] = []
  const unquote = (v: string) => v.trim().replace(/^'(.*)'$|^"(.*)"$/s, '$1$2')
  for (const line of text.split('\n')) {
    const m = /^( *)([^\s#-][^]*?):(?:\s+(.*?))?\s*$/.exec(line)
    if (m === null) continue
    const indent = m[1]!.length
    while (stack.length > 0 && stack[stack.length - 1]!.indent >= indent) stack.pop()
    stack.push({ indent, key: unquote(m[2]!) })
    const keys = stack.map((e) => e.key)
    const value = m[3]
    if (value === undefined || value === '' || value.startsWith('#')) continue
    if (value.startsWith('{') && value.endsWith('}')) {
      for (const pair of value.slice(1, -1).split(',')) {
        const at = pair.indexOf(':')
        if (at > 0) out.push({ keys: [...keys, unquote(pair.slice(0, at))], value: unquote(pair.slice(at + 1)) })
      }
    } else out.push({ keys, value: unquote(value) })
  }
  return out
}

/** The key lines and list items of a YAML file, read with the same stack as `yamlScalars`: `keys`,
 *  each key line's key path (a key whose value is a flow map, `{}`, too); `items`, each list item
 *  (`- x`, at the list's indent or deeper; or a flow list `[a, b]` as a value) with the keys of its
 *  list. A list item that is a map is read as its text. */
function yamlKeys(text: string): { keys: string[][]; items: { keys: string[]; value: string }[] } {
  const keys: string[][] = []
  const items: { keys: string[]; value: string }[] = []
  const stack: { indent: number; key: string }[] = []
  const unquote = (v: string) => v.trim().replace(/^'(.*)'$|^"(.*)"$/s, '$1$2')
  /** A scalar with its comment cut: a quoted one ends at its quote. */
  const scalar = (v: string) => unquote(/^(['"]).*?\1/s.exec(v.trim())?.[0] ?? v.replace(/(?:^|\s)#.*$/s, ''))
  for (const line of text.split('\n')) {
    const item = /^( *)-(?:\s+(.*?))?\s*$/.exec(line)
    if (item !== null) {
      const indent = item[1]!.length
      while (stack.length > 0 && stack[stack.length - 1]!.indent > indent) stack.pop()
      if (item[2] !== undefined && item[2] !== '' && !item[2].startsWith('#')) items.push({ keys: stack.map((e) => e.key), value: scalar(item[2]) })
      continue
    }
    const m = /^( *)([^\s#-][^]*?):(?:\s+(.*?))?\s*$/.exec(line)
    if (m === null) continue
    const indent = m[1]!.length
    while (stack.length > 0 && stack[stack.length - 1]!.indent >= indent) stack.pop()
    stack.push({ indent, key: unquote(m[2]!) })
    const path = stack.map((e) => e.key)
    keys.push(path)
    const value = m[3]?.replace(/\s+#.*$/s, '')
    if (value !== undefined && value.startsWith('[') && value.endsWith(']')) {
      for (const v of value.slice(1, -1).split(',')) if (v.trim() !== '') items.push({ keys: path, value: unquote(v) })
    }
  }
  return { keys, items }
}

/** Does the workspace entry `entry` (a folder, or a glob), read from `from`, reach outside the tree?
 *  A glob by its fixed part: `**` is no folder, any other part with a glob character one folder (and
 *  outside when it holds `..`), so the folder the entry can reach first is what is read. */
function memberOutside(top: string, from: string, entry: string): boolean {
  const parts: string[] = []
  for (const part of entry.split('/')) {
    if (part === '**') continue
    if (/[*?[{(]/.test(part)) {
      if (part.includes('..')) return true
      parts.push('_')
    } else parts.push(part)
  }
  return outsideOf(top, from, parts.join('/') === '' ? '.' : parts.join('/'))
}

/** The entries of `workspaces` in a package.json: an array, or `{packages: [...]}`. */
const workspacesOf = (pkg: Record<string, unknown>): string[] => {
  const w = pkg.workspaces
  const list = Array.isArray(w) ? w : w !== null && typeof w === 'object' && Array.isArray((w as { packages?: unknown }).packages) ? (w as { packages: unknown[] }).packages : []
  return list.filter((e): e is string => typeof e === 'string')
}

/** Each key of a yarn.lock (yarn 1, or berry's), as written: an entry line's keys, comma-joined,
 *  each maybe quoted, `name@spec`. */
function yarnKeys(text: string): { name: string; spec: string }[] {
  const out: { name: string; spec: string }[] = []
  for (const line of text.split('\n')) {
    if (/^\s/.test(line) || line.startsWith('#') || !line.trim().endsWith(':')) continue
    for (const entry of line.trim().slice(0, -1).split(/,\s*/)) {
      const m = /^"?((?:@[^/@]+\/)?[^@"]+)@(.+?)"?$/.exec(entry.trim())
      if (m !== null) out.push({ name: m[1]!, spec: m[2]! })
    }
  }
  return out
}

/** The keys of a pnpm lockfile that say what a value IS, not which package: skipped for the name. */
const PNPM_META = new Set(['specifier', 'version', 'resolution', 'directory', 'tarball', ...FIELDS])

/** (j), what the SENT manifests and lockfiles declare: every local spec (THE LOCAL-SPEC GRAMMAR,
 *  `localPath`) whose folder is outside the tree at `top` (a real path):
 *  - in a sent package.json: each dependency field, `overrides` at any depth, `resolutions`,
 *    `pnpm.overrides`, `pnpm.packageExtensions` (from the manifest's folder);
 *  - in a sent pnpm-workspace.yaml: `overrides`, `packageExtensions` (from its folder);
 *  - in a sent pnpm-lock.yaml: every `link:`/`file:` value and package key, and every
 *    `directory:` resolution (an importer's from that importer's folder, the rest from the
 *    lockfile's);
 *  - in a sent package-lock.json / npm-shrinkwrap.json: each entry's `resolved` and `version` (a
 *    `link` entry's `resolved` as a path), the dependency fields of each workspace entry (from its
 *    folder), and a v1 `dependencies` tree;
 *  - in a sent yarn.lock: each key's spec (yarn 1 keeps it as written, relative to the workspace
 *    that wrote it: a spec a sent manifest declares inside the tree is not named).
 *  An install that COPIES such a folder leaves no link to see, and the target copies its own.
 *  Also every WORKSPACE MEMBER outside the tree (named `a workspace member`, its entry the spec): a
 *  package.json or package.yaml `workspaces` entry (an array, or `{packages: [...]}`), a
 *  pnpm-workspace.yaml `packages` entry (each from its file's folder; a glob by its fixed part,
 *  `memberOutside`; a `!` entry is not read), a pnpm-lock.yaml importer key (from the lockfile's
 *  folder). A file under node_modules is an installed package's, not the tree's: not read. One
 *  entry per package name (per member folder), the manifests' first. */
export function declaredPackages(top: string, sent: readonly string[]): Declared[] {
  const out: Declared[] = []
  const seen = new Set<string>()
  const add = (name: string, spec: string, file: string, key = name) => {
    if (seen.has(key)) return
    seen.add(key)
    out.push({ name, spec, file })
  }
  /** A workspace member `entry` (a folder or a glob) listed in `file`, read from `from`: named when
   *  it reaches outside. The install reads it as a project of its own (pnpm runs its scripts). */
  const member = (entry: string, file: string, from: string) => {
    if (entry.startsWith('!') || !memberOutside(top, from, entry)) return
    add('a workspace member', entry, file, `member ${posix.join(from, entry)}`)
  }
  const read = (rel: string): string | null => {
    try {
      return readFileSync(join(top, rel), 'utf8')
    } catch {
      return null
    }
  }
  const mine = sent.filter((f) => !f.split('/').includes('node_modules'))
  const folderOf = (f: string) => (posix.dirname(f) === '.' ? '' : posix.dirname(f))
  // specs a manifest declares that stay inside the tree, by the manifest's own folder: a yarn 1
  // lockfile keeps the spec as written, relative to the workspace that wrote it
  const inside = new Set<string>()
  /** A spec declared in `file`, read from `from`: named when its local path is outside. */
  const spec = (name: string, s: unknown, file: string, from: string, keepInside = false) => {
    if (typeof s !== 'string') return
    const p = localPath(s)
    if (p === null) return
    if (outsideOf(top, from, p)) add(name, s, file)
    else if (keepInside) inside.add(s)
  }
  const deep = (o: unknown, name: string, file: string, from: string, keepInside = false) => {
    if (typeof o === 'string') spec(name, o, file, from, keepInside)
    else if (o !== null && typeof o === 'object') for (const [k, v] of Object.entries(o)) deep(v, k === '.' ? name : nameOf(k), file, from, keepInside)
  }
  const fields = (deps: Record<string, unknown>, file: string, from: string, keepInside = false) => {
    for (const field of FIELDS) {
      const d = deps[field]
      if (d !== null && typeof d === 'object') for (const [name, s] of Object.entries(d)) spec(name, s, file, from, keepInside)
    }
  }
  for (const file of mine.filter((f) => posix.basename(f) === 'package.json')) {
    let pkg: unknown
    try {
      pkg = JSON.parse(read(file) ?? 'null')
    } catch {
      continue
    }
    if (pkg === null || typeof pkg !== 'object') continue
    const p = pkg as Record<string, unknown>
    const from = folderOf(file)
    fields(p, file, from, true)
    deep(p.overrides, '', file, from, true)
    deep(p.resolutions, '', file, from, true)
    const pnpm = p.pnpm as Record<string, unknown> | undefined
    deep(pnpm?.overrides, '', file, from, true)
    deep(pnpm?.packageExtensions, '', file, from, true)
    for (const w of workspacesOf(p)) member(w, file, from)
  }
  for (const file of mine.filter((f) => posix.basename(f) === 'package.yaml')) {
    const text = read(file)
    if (text === null) continue
    for (const { keys, value } of yamlKeys(text).items) {
      if (keys[0] === 'workspaces' && (keys.length === 1 || (keys.length === 2 && keys[1] === 'packages'))) member(value, file, folderOf(file))
    }
  }
  for (const file of mine.filter((f) => posix.basename(f) === 'pnpm-workspace.yaml')) {
    const text = read(file)
    if (text === null) continue
    for (const { keys, value } of yamlScalars(text)) {
      if (keys[0] === 'overrides' || keys[0] === 'packageExtensions') spec(nameOf(keys[keys.length - 1]!), value, file, folderOf(file))
    }
    for (const { keys, value } of yamlKeys(text).items) if (keys.length === 1 && keys[0] === 'packages') member(value, file, folderOf(file))
  }
  const locks = mine.filter((f) => (READ_LOCKS as readonly string[]).includes(posix.basename(f))).sort()
  for (const file of locks) {
    const text = read(file)
    if (text === null) continue
    const base = posix.basename(file)
    const here = folderOf(file)
    if (base === 'pnpm-lock.yaml') {
      const LINKED = /^(?:link|file):/
      for (const { keys, value } of yamlScalars(text)) {
        // an importer's values are read from its own folder; the rest from the lockfile's
        const from = keys[0] === 'importers' && keys.length > 1 ? posix.join(here, keys[1]!) : here
        const owner = [...keys].reverse().find((k) => !PNPM_META.has(k))
        const name = owner === undefined ? '' : nameOf(owner)
        if (keys[keys.length - 1] === 'directory') {
          if (outsideOf(top, from, value)) add(name, `directory ${value}`, file)
        } else if (LINKED.test(value)) spec(name, value, file, from)
      }
      // an importer is a workspace member: its key is its folder, from the lockfile's
      for (const keys of yamlKeys(text).keys) if (keys.length === 2 && keys[0] === 'importers' && outsideOf(top, here, keys[1]!)) add('a workspace member', keys[1]!, file, `member ${posix.join(here, keys[1]!)}`)
      // a package or snapshot key `name@file:…` / `name@link:…` (peer suffixes cut), from the lockfile's folder
      for (const line of text.split('\n')) {
        const k = /^ {2}'?((?:@[^/@\s]+\/)?[^@\s']+)@((?:link|file):[^(\s']*?)(?:\(.*)?'?:\s*$/.exec(line)
        if (k !== null) spec(k[1]!, k[2]!, file, here)
      }
    } else if (base === 'yarn.lock') {
      for (const k of yarnKeys(text)) {
        const s = k.spec.replace(/::.*$/, '')
        if (inside.has(s)) continue
        // yarn 1 reads a spec with no protocol that is no range as a folder when one with a
        // package.json is there (`x/../../helper`), and keeps it as written: read as a path
        if (!s.includes(':') && localPath(s) === null) {
          if (outsideOf(top, here, s)) add(k.name, s, file)
        } else spec(k.name, s, file, here)
      }
    } else {
      let lock: unknown
      try {
        lock = JSON.parse(text)
      } catch {
        continue
      }
      if (lock === null || typeof lock !== 'object') continue
      const packages = (lock as { packages?: unknown }).packages
      if (packages !== null && typeof packages === 'object') {
        for (const [key, e] of Object.entries(packages as Record<string, unknown>)) {
          if (e === null || typeof e !== 'object') continue
          const entry = e as { resolved?: unknown; link?: unknown; version?: unknown }
          const at = key.lastIndexOf('node_modules/')
          const name = at < 0 ? key : key.slice(at + 'node_modules/'.length)
          if (entry.link === true && typeof entry.resolved === 'string') {
            if (outsideOf(top, here, entry.resolved)) add(name, entry.resolved, file)
          } else for (const v of [entry.resolved, entry.version]) spec(name, v, file, here)
          // a workspace entry (the root's `""` too) repeats its manifest: its specs, from its folder
          if (at < 0) fields(entry as Record<string, unknown>, file, posix.join(here, key))
        }
      }
      // lockfile v1: a tree of `dependencies`, each with its `version` (and `resolved`)
      const tree = (deps: unknown) => {
        if (deps === null || typeof deps !== 'object') return
        for (const [name, e] of Object.entries(deps as Record<string, unknown>)) {
          if (e === null || typeof e !== 'object') continue
          const entry = e as { resolved?: unknown; version?: unknown; dependencies?: unknown }
          for (const v of [entry.resolved, entry.version]) spec(name, v, file, here)
          tree(entry.dependencies)
        }
      }
      tree((lock as { dependencies?: unknown }).dependencies)
    }
  }
  return out
}

/** The lockfiles (j) reads (`declaredPackages`). */
export const READ_LOCKS = ['pnpm-lock.yaml', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock'] as const
/** Lockfiles of package managers (j) does not read: named on the line, never counted. */
const UNREAD_LOCKS = ['bun.lock', 'bun.lockb', 'deno.lock', 'vlt-lock.json']
/** The manifests a package manager reads: npm, yarn and pnpm's package.json, pnpm's package.yaml
 *  and package.json5. */
const MANIFESTS = ['package.json', 'package.yaml', 'package.json5']

/** A sent manifest that declares a dependency with no lockfile (j) reads sent for it: the manifest,
 *  and the lockfiles beside or above it that are not read. */
export interface Unlocked {
  manifest: string
  unread: string[]
  /** A yarn 1 lockfile IS sent for it, and does not hold these dependencies (`yarn1Missing`). */
  missing?: { lock: string; deps: string[] }
}

/** The yarn 1 dependency fields: a peer dependency is not installed, so not written. */
const YARN1_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'] as const

/** A glob of `workspaces` as a regex on a folder relative to the root: `**` any folders, `*` and
 *  `?` within one, `{a,b}`, `[…]`. */
function globRegex(glob: string): RegExp {
  const g = glob.replace(/^\.\//, '').replace(/\/+$/, '')
  let out = ''
  let depth = 0
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!
    if (c === '*' && g[i + 1] === '*') {
      out += g[i + 2] === '/' ? '(?:.*/)?' : '.*'
      i += g[i + 2] === '/' ? 2 : 1
    } else if (c === '*') out += '[^/]*'
    else if (c === '?') out += '[^/]'
    else if (c === '{') {
      out += '(?:'
      depth++
    } else if (c === '}' && depth > 0) {
      out += ')'
      depth--
    } else if (c === ',' && depth > 0) out += '|'
    else if (c === '[') {
      const end = g.indexOf(']', i + 1)
      if (end < 0) out += '\\['
      else {
        out += `[${g.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`
        i = end
      }
    } else out += c.replace(/[.+^$(){}|\\]/g, '\\$&')
  }
  try {
    return new RegExp(`^${out}${')'.repeat(depth)}$`)
  } catch {
    // a glob this cannot read matches every folder: a member too many is checked, never one too few
    return /^/
  }
}

/** yarn 1 does not check a WORKSPACE MEMBER against yarn.lock, even with `--frozen-lockfile`: it
 *  resolves a member's dependency the lockfile does not hold anew. So for each sent yarn.lock that is
 *  not yarn berry's (berry's has `__metadata`, and `--immutable` checks every workspace; an empty
 *  file is yarn 1's), each dependency (`YARN1_FIELDS`) that the root manifest beside it, or a sent
 *  member its `workspaces` globs match, declares must be a key `name@spec` as written. A member's
 *  dependency on another member by a range is linked and never written, so it is not asked for.
 *  By manifest: the lockfile, and the dependencies it does not hold. */
function yarn1Missing(top: string, mine: readonly string[]): Map<string, { lock: string; deps: string[] }> {
  const out = new Map<string, { lock: string; deps: string[] }>()
  const json = (rel: string): Record<string, unknown> | null => {
    try {
      const o = JSON.parse(readFileSync(join(top, rel), 'utf8')) as unknown
      return o !== null && typeof o === 'object' && !Array.isArray(o) ? (o as Record<string, unknown>) : null
    } catch {
      return null
    }
  }
  for (const lock of mine.filter((f) => posix.basename(f) === 'yarn.lock').sort()) {
    let text: string
    try {
      text = readFileSync(join(top, lock), 'utf8')
    } catch {
      continue
    }
    if (/^"?__metadata"?:/m.test(text)) continue
    const keys = new Set(yarnKeys(text).map((k) => `${k.name}@${k.spec}`))
    const dir = posix.dirname(lock) === '.' ? '' : `${posix.dirname(lock)}/`
    const rootFile = `${dir}package.json`
    const root = mine.includes(rootFile) ? json(rootFile) : null
    if (root === null) continue
    const globs = workspacesOf(root).filter((g) => !g.startsWith('!')).map(globRegex)
    const members = mine.filter((f) => f !== rootFile && posix.basename(f) === 'package.json' && f.startsWith(dir) && globs.some((g) => g.test(posix.dirname(f.slice(dir.length)))))
    const pkgs = new Map([rootFile, ...members].map((f) => [f, f === rootFile ? root : json(f)] as const))
    const names = new Set(members.map((f) => pkgs.get(f)?.name).filter((n): n is string => typeof n === 'string'))
    for (const [file, pkg] of pkgs) {
      if (pkg === null || out.has(file)) continue
      const deps: string[] = []
      for (const field of YARN1_FIELDS) {
        const d = pkg[field]
        if (d === null || typeof d !== 'object') continue
        for (const [name, s] of Object.entries(d)) {
          if (typeof s !== 'string' || (names.has(name) && !/[/:]/.test(s))) continue
          if (!keys.has(`${name}@${s}`) && !deps.includes(name)) deps.push(name)
        }
      }
      if (deps.length > 0) out.set(file, { lock, deps })
    }
  }
  return out
}

/** Does the manifest text `text` (named `base`) declare a dependency: a dependency field
 *  (`FIELDS`) that is not empty? package.json is read as JSON (one that does not parse declares,
 *  so it fails closed); package.yaml and package.json5 are not parsed: one that names a dependency
 *  field as a key declares, unless the field is written empty (`{}`). */
function declares(base: string, text: string): boolean {
  if (base === 'package.json' || base === 'package.json5') {
    try {
      const o = JSON.parse(text) as unknown
      if (o === null || typeof o !== 'object') return false
      return FIELDS.some((f) => {
        const v = (o as Record<string, unknown>)[f]
        return v !== undefined && v !== null && !(typeof v === 'object' && Object.keys(v).length === 0)
      })
    } catch {
      if (base === 'package.json') return true
    }
  }
  return FIELDS.some((f) => new RegExp(`(?:^|[\\s{,'"])${f}['"]?[\\t ]*:(?![\\t ]*\\{[\\t ]*\\}[\\t ]*,?[\\t ]*(?:#.*)?$)`, 'm').test(text))
}

/** (j), THE LOCKFILE: every sent manifest (`MANIFESTS`, none under node_modules) that declares a
 *  dependency (`declares`) with no lockfile this module reads (`READ_LOCKS`) sent in its folder or a
 *  folder above it inside the tree. With the lockfile sent, the package manager has written each
 *  local package in its own form, and the lockfile readers name one outside; with none, the install
 *  resolves the manifests anew, by a grammar that has no end (`workspace:../x`, a catalog, a path
 *  yarn reads as a folder), so the run stays here. Also, with `missing`, a manifest whose yarn 1
 *  lockfile is sent and does not hold a dependency it declares (`yarn1Missing`). Sorted by path. */
export function unlockedManifests(top: string, sent: readonly string[]): Unlocked[] {
  const mine = sent.filter((f) => !f.split('/').includes('node_modules'))
  const have = new Set(mine)
  const stale = yarn1Missing(top, mine)
  const out: Unlocked[] = []
  for (const file of mine.filter((f) => MANIFESTS.includes(posix.basename(f))).sort()) {
    let text: string
    try {
      text = readFileSync(join(top, file), 'utf8')
    } catch {
      continue
    }
    if (!declares(posix.basename(file), text)) continue
    const above: string[] = []
    for (let d = posix.dirname(file); ; d = posix.dirname(d)) {
      above.push(d === '.' ? '' : `${d}/`)
      if (d === '.') break
    }
    if (above.some((d) => READ_LOCKS.some((l) => have.has(`${d}${l}`)))) {
      const missing = stale.get(file)
      if (missing !== undefined) out.push({ manifest: file, unread: [], missing })
      continue
    }
    out.push({ manifest: file, unread: above.flatMap((d) => UNREAD_LOCKS.filter((l) => have.has(`${d}${l}`)).map((l) => `${d}${l}`)) })
  }
  return out
}

/** A sent file that can change what the install resolves by code: the file, and why. */
export interface InstallCode {
  file: string
  why: string
}

/** pnpm's config-dependency plugins: their pnpmfile runs at every install. */
const pnpmPlugin = (n: string): boolean => n.startsWith('pnpm-plugin-') || n.startsWith('@pnpm/plugin-') || (n.startsWith('@') && n.includes('/pnpm-plugin-'))

/** Is `key` a key of the YAML `text`, at any indent (a flow map's first key too), outside a comment? */
const yamlHas = (text: string, key: string): boolean => new RegExp(`^[\\t ]*(?:\\{[\\t ]*)?(["']?)${key}\\1[\\t ]*:`, 'm').test(text)

/** (j), what CODE may add to the install: every sent file (none under node_modules) that can change
 *  what the install resolves, as pnpm and yarn read them: a pnpmfile (`.pnpmfile.cjs`,
 *  `.pnpmfile.mjs`); a `pnpmfile` or `global-pnpmfile` setting in a `.npmrc`; a `pnpmfile` or
 *  `globalPnpmfile` setting, or a config-dependency plugin, in a pnpm-workspace.yaml (a plugin in a
 *  package.json's `pnpm.configDependencies` too); `packageExtensions` or `plugins` in a
 *  `.yarnrc.yml`. Code cannot be read for what it adds (a dependency on a folder outside the tree,
 *  linked deep in the store); a setting that names code, or an extension that names only a spec
 *  inside, is named all the same. */
export function installCode(top: string, sent: readonly string[]): InstallCode[] {
  const out: InstallCode[] = []
  const read = (rel: string): string => {
    try {
      return readFileSync(join(top, rel), 'utf8')
    } catch {
      return ''
    }
  }
  for (const file of sent.filter((f) => !f.split('/').includes('node_modules'))) {
    const base = posix.basename(file)
    if (base === '.pnpmfile.cjs' || base === '.pnpmfile.mjs') out.push({ file, why: 'a pnpmfile' })
    else if (base === '.npmrc') {
      const text = read(file)
      for (const key of ['pnpmfile', 'global-pnpmfile']) if (new RegExp(`^[\\t ]*${key}(?:\\[\\])?[\\t ]*=`, 'm').test(text)) out.push({ file, why: `the ${key} setting` })
    } else if (base === '.yarnrc.yml') {
      const text = read(file)
      for (const key of ['packageExtensions', 'plugins']) if (yamlHas(text, key)) out.push({ file, why: key })
    } else if (base === 'pnpm-workspace.yaml') {
      const text = read(file)
      for (const key of ['pnpmfile', 'globalPnpmfile']) if (yamlHas(text, key)) out.push({ file, why: `the ${key} setting` })
      const plugins = new Set(yamlScalars(text).filter(({ keys }) => keys[0] === 'configDependencies' && keys.length > 1 && pnpmPlugin(keys[1]!)).map(({ keys }) => keys[1]!))
      for (const p of plugins) out.push({ file, why: `a config-dependency plugin, ${p}` })
    } else if (base === 'package.json') {
      let deps: unknown
      try {
        deps = (JSON.parse(read(file) || 'null') as { pnpm?: { configDependencies?: unknown } } | null)?.pnpm?.configDependencies
      } catch {
        continue
      }
      if (deps !== null && typeof deps === 'object') for (const p of Object.keys(deps).filter(pnpmPlugin)) out.push({ file, why: `a config-dependency plugin, ${p}` })
    }
  }
  return out
}

export type ShapeItem = 'history' | 'tree' | 'specs' | 'links' | 'config' | 'packages' | 'ssh' | 'selection' | 'folders' | 'allowOnly'

export interface ShapeFacts {
  /** Why the history is not a full one (store.ts `historyProblem`), or null. */
  history: string | null
  /** Nested repositories and submodules git does not ignore, relative to the top. */
  nested: readonly string[]
  /** Sent paths whose `filter` attribute names a filter: [path, filter]. `lfs` is allowed. */
  filters: readonly (readonly [string, string])[]
  /** The top of the git work tree (a real path). */
  top: string
  /** Every test file vitest resolved here: its absolute path as vitest globbed it (read with `specPath`). */
  specs: readonly string[]
  /** The projects whose resolved allowOnly is not the root's (their names). */
  ownAllowOnly: readonly string[]
  /** The files that are sent, relative to `top`. */
  sent: readonly string[]
  /** Every sent file that is a link here, with its text (`sentLinks`): what the link items read,
   *  and what the staged links are compared with (`linksMoved`). */
  links: ReadonlyMap<string, string>
  /** (i): every config file vitest resolved (absolute paths). */
  configs: readonly string[]
  /** (j): the linked packages out of the tree (`linkedPackages`), from the top. */
  packages: readonly string[]
  declared: readonly Declared[]
  /** (j): the sent files that can change what the install resolves by code (`installCode`). */
  code: readonly InstallCode[]
  /** (j): the sent manifests that declare a dependency with no lockfile read (`unlockedManifests`). */
  unlocked: readonly Unlocked[]
  /** Each target the run may go to: its name and its ssh words (the program first). */
  ssh: readonly (readonly [string, readonly string[] | undefined])[]
  /** A file selection made from this checkout (`--changed`, `--last-failed`, `vitest related`), or null. */
  selection: string | null
  /** The content folders (real paths), and the queue folder (null: no queue is used). */
  folders: { content: readonly string[]; queue: string | null }
}

export interface ShapeFailure {
  item: ShapeItem
  /** The line: what failed, and what to do. May name a path of the tree, never a value. */
  line: string
  /** The journal row's reason: no absolute path, no value. */
  journal: string
}

/** The link rule, as the lines say it. */
const RULE = 'its text relative, with no backslash, inside the tree, reaching a sent file or a folder that holds one, through no other link'

const few = (xs: readonly string[]) => (xs.length <= 3 ? xs.join(', ') : `${xs.slice(0, 3).join(', ')} and ${xs.length - 3} more`)

/** The first item of the supported shape that `f` fails, or null when the run may go. */
export function supportedShape(f: ShapeFacts): ShapeFailure | null {
  if (f.history !== null) return { item: 'history', line: f.history, journal: `history: ${f.history.split(':')[0]}` }
  if (f.nested.length > 0) {
    const list = few(f.nested)
    return { item: 'tree', line: `a nested git repository or submodule is in the tree, and is not sent: ${list}. Ignore it in .gitignore, or run here.`, journal: `nested: ${list}` }
  }
  const marked = f.filters.filter(([, v]) => v !== 'lfs').map(([p, v]) => `${p} (filter=${v})`)
  if (marked.length > 0) {
    const list = few(marked)
    return { item: 'tree', line: `a file has a filter attribute (git-crypt, a redacting filter): its plain text would be sent as it is here: ${list}. Run here.`, journal: `filter attribute: ${list}` }
  }
  const sent = new Set(f.sent)
  const outside: string[] = []
  const missing: string[] = []
  const linked: string[] = []
  const reals = new Map<string, string>()
  const real = (p: string) => reals.get(p) ?? (reals.set(p, realPath(p)), reals.get(p)!)
  for (const s of new Set(f.specs)) {
    const at = specPath(f.top, s, sent, f.links, real)
    if (at.kind === 'outside') {
      outside.push(s)
      continue
    }
    const shown = at.spelled
    if (at.kind === 'link') {
      if (at.why === 'not sent') missing.push(at.link !== shown ? `${shown} (link ${at.link})` : shown)
      else linked.push(`${shown} (link ${at.link}: ${at.why})`)
    } else if (!sent.has(at.rel)) missing.push(shown)
  }
  if (linked.length > 0) {
    const list = few(linked)
    return {
      item: 'specs',
      line: `a test file is reached through a link that does not keep to the link rule (${RULE}), so the target could reach another file, or none: ${list}. Make the link keep to the rule, or run here.`,
      journal: `specs through a link: ${list}`,
    }
  }
  if (outside.length > 0) {
    return { item: 'specs', line: `a test file is outside the git work tree, so it is not sent: ${few(outside)}. Run here.`, journal: `specs: ${outside.length} outside the git work tree` }
  }
  if (missing.length > 0) {
    const list = few(missing)
    return { item: 'specs', line: `a test file is not sent (git ignores it, or it is not in the tree as git lists it): ${list}. Track it, or run here.`, journal: `specs not sent: ${list}` }
  }
  const broken: string[] = []
  for (const [rel, text] of f.links) {
    const why = linkProblem(f.top, rel, text, sent)
    if (why !== null) broken.push(`${rel} (${why})`)
  }
  if (broken.length > 0) {
    const list = few(broken)
    return {
      item: 'links',
      line: `a sent link does not keep to the link rule (${RULE}), so on the target it could reach another file, or none: ${list}. Make the link keep to the rule, or run here.`,
      journal: `links break the link rule: ${list}`,
    }
  }
  const configs: string[] = []
  for (const c of new Set(f.configs)) {
    // AS VITE RESOLVED IT, part by part, the same reading as a test file's: a link on the way must be
    // sent and keep to the link rule, and the file it reaches must be sent
    const at = specPath(f.top, c, sent, f.links, real)
    if (at.kind === 'outside') configs.push(relative(f.top, realPath(c)).split(sep).join('/'))
    else if (at.kind === 'link') configs.push(at.link === at.spelled && at.why === 'not sent' ? at.spelled : `${at.spelled} (link ${at.link}: ${at.why})`)
    else if (!sent.has(at.rel)) configs.push(at.spelled)
  }
  if (configs.length > 0) {
    return {
      item: 'config',
      line: `a config file this run loaded is not sent (it is outside the git work tree, git ignores it, or a link on its path is not sent or breaks the link rule), so the target would load its own file at that place, or none: ${few(configs)}. Move it into the repository and track it, or run here.`,
      journal: `config: ${configs.length} not sent`,
    }
  }
  if (f.packages.length > 0) {
    const list = few(f.packages)
    return {
      item: 'packages',
      line: `a package in node_modules is a link to a folder outside the tree that is in no node_modules folder (a file: or link: dependency), so the target would load its own copy, or none: ${list}. Move the package into the repository, or run here.`,
      journal: `packages: ${list}`,
    }
  }
  if (f.declared.length > 0) {
    return {
      item: 'packages',
      line: `a dependency is declared on a folder outside the tree (a local spec: file:, link:, portal:, exec:, git+file:, or a path such as ../x; in a package.json, pnpm-workspace.yaml or a lockfile), so the target would install its own copy of that folder, or none: ${few(f.declared.map((d) => `${d.name} (${d.spec}, ${d.file})`))}. Move the package into the repository, or run here.`,
      journal: `declared: ${few(f.declared.map((d) => d.name))}`,
    }
  }
  if (f.code.length > 0) {
    return {
      item: 'packages',
      line: `a sent file can change what the install resolves (a pnpmfile, a setting that loads one, a pnpm config-dependency plugin, or yarn's packageExtensions or plugins), and code cannot be read for what it adds, such as a dependency on a folder outside the tree: ${few(f.code.map((c) => `${c.file} (${c.why})`))}. Remove it, or run here.`,
      journal: `install code: ${few([...new Set(f.code.map((c) => c.file))])}`,
    }
  }
  const noLock = f.unlocked.filter((u) => u.missing === undefined)
  if (noLock.length > 0) {
    return {
      item: 'packages',
      line: `a manifest declares a dependency, and no lockfile this module reads was sent for it (pnpm-lock.yaml, package-lock.json, npm-shrinkwrap.json or yarn.lock, in its folder or a folder above it in the tree), so the target's install would resolve it anew, and a dependency on a folder outside the tree can hide there: ${few(noLock.map((u) => `${u.manifest} (no lockfile sent${u.unread.length > 0 ? `; ${u.unread.join(', ')} is not read` : ''})`))}. Send its lockfile, or run here.`,
      journal: `no lockfile: ${few(noLock.map((u) => u.manifest))}`,
    }
  }
  const stale = f.unlocked.filter((u) => u.missing !== undefined)
  if (stale.length > 0) {
    return {
      item: 'packages',
      line: `a manifest declares a dependency that the yarn 1 lockfile sent for it does not hold (yarn 1 installs a workspace member's dependencies without checking them against yarn.lock, even with --frozen-lockfile), so the target's install would resolve it anew, and a dependency on a folder outside the tree can hide there: ${few(stale.map((u) => `${u.manifest} (${u.missing!.deps.join(', ')} not in ${u.missing!.lock})`))}. Update the lockfile (yarn install), or run here.`,
      journal: `not in yarn.lock: ${few(stale.map((u) => u.manifest))}`,
    }
  }
  for (const [name, words] of f.ssh) {
    const why = sshWordProblem((words ?? ['ssh']).slice(1))
    if (why !== null) return { item: 'ssh', line: `target "${name}": ${why}`, journal: `ssh: target ${name}` }
  }
  if (f.ownAllowOnly.length > 0) {
    const list = few(f.ownAllowOnly)
    return {
      item: 'allowOnly',
      line: `a project sets its own allowOnly (${list}), and the target would run every project with this run's value. Run here, or set allowOnly at the root only.`,
      journal: `allowOnly: ${list}`,
    }
  }
  if (f.selection !== null) {
    return { item: 'selection', line: `${f.selection} picks its files from this checkout, so it runs here (the target's tree is clean at the snapshot, and has no results cache)`, journal: `selection: ${f.selection}` }
  }
  if (f.folders.queue !== null) {
    const q = f.folders.queue
    if (f.folders.content.some((c) => within(c, q))) {
      return {
        item: 'folders',
        line: 'the cache folder (DVITEST_CACHE_DIR) or the temp folder is the queue folder (DVITEST_QUEUE_DIR) or inside it, and the queue folder may be shared: a copy of the tree is never put there. Point them at different folders.',
        journal: 'folders: content inside the queue folder',
      }
    }
  }
  return null
}
