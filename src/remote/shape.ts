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
//     be sent, with relative text that stays inside the tree, and the file it reaches must be sent
//     too. A link git ignores is not on the target, and a link that leaves the tree reaches there
//     whatever the target has at that place (or nothing). A part of a link's text that a later `..`
//     climbs out of must be a folder that holds a sent file: the target has no other folders.
// (h) LINKS, checked right after (c): no sent link, on a test file's path or not, whose text is
//     absolute or climbs out of the tree (read as `specPath` reads it). A test that imports a helper
//     through one would import, on the target, whatever the target has at that place.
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
// The merge base being an ancestor of the remote sha by real parents is checked in the store, as a
// guard behind (a) (sendcheck.ts).
import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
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

/** Where a test file's path leads in the tree at `top` (a real path):
 *  - `in`: to `rel`, every link on the way followed, each one sent, relative, inside the tree;
 *  `spelled` is the path as vitest globbed it, from the top (no link followed);
 *  - `outside`: the path is not under the tree at all;
 *  - `link`: through `link` (relative to the top), a link that is not sent, whose text is absolute
 *    or leaves the tree (`leaves`), or whose text climbs out of a folder that holds no sent file
 *    (`unsent folder`: it is not on the target, so the path does not resolve there). */
export type SpecPath = { kind: 'outside' } | ({ kind: 'in'; rel: string } | { kind: 'link'; link: string; why: 'not sent' | 'leaves' | 'unsent folder' }) & { spelled: string }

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

/** Read `p` (a test file's absolute path as vitest globbed it) part by part from the tree at `top`
 *  (a real path): the folder above it that IS the top (by real path; the first from the root, so a
 *  link inside the tree to the top is still a link), then every part below it, a link followed as
 *  the target will follow it (its text, from its own folder), and checked. */
export function specPath(top: string, p: string, sent: ReadonlySet<string>, real: (p: string) => string = realPath): SpecPath {
  const parts = p.split(/[\\/]+/).filter(Boolean)
  let i = 0
  const root = isAbsolute(p) ? '/' : ''
  for (; i < parts.length; i++) if (real(join(root, ...parts.slice(0, i))) === top) break
  if (i >= parts.length) return { kind: 'outside' }
  let rest = parts.slice(i)
  const spelled = rest.join('/')
  let lastLink = ''
  for (let hops = 0; hops <= 40; hops++) {
    const done: string[] = []
    let next: string[] | null = null
    for (let k = 0; k < rest.length; k++) {
      const c = rest[k]!
      if (c === '.') continue
      if (c === '..') {
        if (done.length === 0) return { kind: 'link', link: lastLink, why: 'leaves', spelled }
        // every part in `done` is a folder, or nothing (a link was replaced by its text): the
        // target has it only when it holds a sent file
        if (!foldersOf(sent).has(done.join('/'))) return { kind: 'link', link: lastLink, why: 'unsent folder', spelled }
        done.pop()
        continue
      }
      done.push(c)
      const sub = done.join('/')
      let isLink = false
      try {
        isLink = lstatSync(join(top, sub)).isSymbolicLink()
      } catch {
        // not there: it is no link, and the sent list answers for it
      }
      if (!isLink) continue
      lastLink = sub
      const text = readlinkSync(join(top, sub))
      if (!sent.has(sub)) return { kind: 'link', link: sub, why: 'not sent', spelled }
      if (isAbsolute(text)) return { kind: 'link', link: sub, why: 'leaves', spelled }
      next = [...done.slice(0, -1), ...text.split(/[\\/]+/).filter(Boolean), ...rest.slice(k + 1)]
      break
    }
    if (next === null) return { kind: 'in', rel: done.join('/'), spelled }
    rest = next
  }
  return { kind: 'link', link: lastLink, why: 'leaves', spelled }
}

export type ShapeItem = 'history' | 'tree' | 'specs' | 'links' | 'ssh' | 'selection' | 'folders' | 'allowOnly'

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

const within = (p: string, dir: string): boolean => {
  const rel = relative(dir, p)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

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
    const at = specPath(f.top, s, sent, real)
    if (at.kind === 'outside') {
      outside.push(s)
      continue
    }
    const shown = at.spelled
    const named = at.kind === 'link' && at.link !== shown ? `${shown} (link ${at.link})` : shown
    if (at.kind === 'link') (at.why === 'not sent' ? missing : linked).push(named)
    else if (!sent.has(at.rel)) missing.push(named)
  }
  if (linked.length > 0) {
    const list = few(linked)
    return {
      item: 'specs',
      line: `a test file is reached through a link whose text is absolute, leaves the git work tree, or climbs out of a folder that is not sent, so the target would reach another file, or none: ${list}. Make the link relative and inside the tree, or run here.`,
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
  const leaving: string[] = []
  for (const s of f.sent) {
    let isLink = false
    try {
      isLink = lstatSync(join(f.top, s)).isSymbolicLink()
    } catch {
      // gone since the list was made: no link
    }
    if (!isLink) continue
    const at = specPath(f.top, join(f.top, s), sent, real)
    if (at.kind === 'link' && at.why === 'leaves') leaving.push(s)
  }
  if (leaving.length > 0) {
    const list = few(leaving)
    return {
      item: 'links',
      line: `a sent link's text is absolute or leaves the git work tree, so on the target it reaches another file, or none: ${list}. Make the link relative and inside the tree, or run here.`,
      journal: `links leave the tree: ${list}`,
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
