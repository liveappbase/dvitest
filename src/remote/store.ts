// THE HISTORY STORE: a bare repository dvitest owns, in its cache folder, one per clone (its
// worktrees share it). The
// history a target gets is pushed FROM HERE, never from the user's repository: a push from the
// user's repository reads that repository and its config (its hooks, `push.followTags` and every
// tag it would follow, `remote.*` and `url.*` rules, notes and replace refs, a credential helper,
// `push.gpgSign`), and none of that may decide what leaves.
//
// What the store holds: the remote ref's sha and its history (packed by the user's own git from the
// user's repository, by sha, with no tags and no hook; indexed IN the store; incremental after the
// first), the blobs of the snapshots of runs that PASSED the scan, and the
// snapshot commits. A run the scan refuses leaves no object in the store: the blobs of a run are
// written into a folder of the run's own (`objects`, removed when the run's check ends) and copied
// into the store only after the scan passed (`keepObjects`). Every command dvitest runs in the store
// has the user's global and system config shut out, no git variable of this process, and no hook
// (`OWN_CONFIG`).
//
// THE REMOTE REF'S HISTORY IS PACKED BY THE USER'S OWN GIT, not fetched: a fetch would run git's
// upload-pack in the user's repository with the store's config (the user's shut out), and
// upload-pack checks who owns the repository, so one the user's git trusts through
// `safe.directory` (another user owns it: a devcontainer, a CI container, a bind mount) would be
// refused. `pack-objects` run as the user runs git reads exactly what the user's git reads.
//
// THE STEPS THAT READ THE USER'S CONFIG: the `filter` attribute of every sent path, and the blob id
// of a changed file "the way git would store it" (`storedIds`): with the user's repository as
// GIT_DIR (its config and its `info/attributes`), the staged copy as its work tree (the
// `.gitattributes` that are sent), and the run's own object folder. So a clean filter or an eol rule
// of the user's applies (CRLF to LF) to the SNAPSHOT's blobs, and nothing is written into the user's
// `.git`. A clean filter is a command the user configured; it runs here as it runs on `git add`.
// What is SCANNED is never decided from these ids (sendcheck.ts): a filter's output is not what a
// transport sends.
//
// EVERY GIT CALL IN THE USER'S REPOSITORY sees what the user's git sees in that repository, not
// what the process that started this one set (`userEnv`): no GIT_* variable of this process but the
// config files (a run from a git hook has GIT_DIR, GIT_INDEX_FILE or GIT_CONFIG_PARAMETERS set), and
// attributes from the work tree (`USER_GIT`: GIT_ATTR_SOURCE or `attr.tree` could hide a filter).
//
// EVERY GIT CALL IN THE USER'S REPOSITORY READS THE REAL HISTORY (`USER_GIT_ENV`): no grafts file
// and no replace refs. A graft can make a local, never pushed commit the merge base (and the
// history the pack carries), and a replace ref can show other objects than the ones that are
// there. A checkout that HAS grafts, replace refs, a shallow history or missing blobs (a partial
// clone) stays here anyway (`historyProblem`, part of the supported shape: shape.ts); this is the
// second wall. The third is in the store, where no graft or replace ref exists: the merge base must
// be an ancestor of the remote sha by real parents (`isAncestor`).
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

/** The options of every git command dvitest runs in a repository it owns: no hook, no split
 *  index, no file-system monitor, no signing. */
export const OWN_CONFIG: readonly string[] = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.splitIndex=false',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.untrackedCache=false',
  '-c',
  'commit.gpgSign=false',
]

/** What every git call in a repository reads besides its own: no grafts file, no replace refs. */
export const USER_GIT_ENV: Readonly<Record<string, string>> = { GIT_GRAFT_FILE: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1' }

/** The git variables of this process a call in the user's repository keeps, as the user's own
 *  settings, the way HOME is kept:
 *  - the config FILES: GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM and GIT_CONFIG_NOSYSTEM name which files
 *    hold the user's config. Dropped, git would read ~/.gitconfig and the system file instead, which
 *    are just as much the user's: so the names the user chose are the ones read.
 *  - DISCOVERY: GIT_CEILING_DIRECTORIES and GIT_DISCOVERY_ACROSS_FILESYSTEM bound where git looks
 *    for a repository. Dropped, a call could find an outer repository the user's git does not.
 *  Every other GIT_* variable is a setting of the process that started this one (a hook's GIT_DIR,
 *  GIT_INDEX_FILE, GIT_ATTR_SOURCE; config an outer `git -c` puts in the ENVIRONMENT:
 *  GIT_CONFIG_PARAMETERS, GIT_CONFIG_COUNT with its GIT_CONFIG_KEY_n and GIT_CONFIG_VALUE_n), and
 *  is not passed on. */
const USER_CONFIG_FILES = new Set(['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM'])
const USER_DISCOVERY = new Set(['GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM'])

/** The options of every git call in the user's repository: attributes from the work tree, never
 *  from a tree a config names (`attr.tree`; an empty value is no tree, and an old git ignores the
 *  key), so no filter attribute can be hidden from the shape check. */
/** The variables that name the user's config and ignore files, as this process has them: the config
 *  FILES above, and XDG_CONFIG_HOME (git's default global config and ignore file are under it). For
 *  a child given a fixed environment that runs git in the user's repository (rtest's own git). */
export function userConfigEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const k of [...USER_CONFIG_FILES, 'XDG_CONFIG_HOME']) if (process.env[k] !== undefined) env[k] = process.env[k]!
  return env
}

export const USER_GIT: readonly string[] = ['-c', 'attr.tree=']

/** This process's environment for a git call in the USER'S repository: no git variable of the
 *  process that started this one (but the user's own: the config files and discovery), the real
 *  history only; then `extra`. */
export function userEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_') || USER_CONFIG_FILES.has(k) || USER_DISCOVERY.has(k)) env[k] = v
  return { ...env, ...USER_GIT_ENV, ...extra }
}

/** This process's environment (or `from`) with none of git's own variables, the user's global and
 *  system git config shut out, no prompt, no grafts and no replace refs; then `extra`. */
export function ownEnv(extra: Record<string, string> = {}, from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(from)) if (!k.startsWith('GIT_')) env[k] = v
  return { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', ...USER_GIT_ENV, ...extra }
}

const BIG = 1024 * 1024 * 1024

/** A git command in the store `store`; its output as text. Throws with git's own message. */
export function ownGit(store: string, args: readonly string[], o: { input?: string | Buffer; env?: Record<string, string> } = {}): string {
  return execFileSync('git', ['--git-dir', store, ...OWN_CONFIG, ...args], {
    env: ownEnv(o.env),
    input: o.input,
    encoding: 'utf8',
    maxBuffer: BIG,
    stdio: [o.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  })
}

/** The same, its output as bytes. */
export function ownGitBytes(store: string, args: readonly string[], input: string): Buffer {
  return execFileSync('git', ['--git-dir', store, ...OWN_CONFIG, ...args], { env: ownEnv(), input, maxBuffer: BIG, stdio: ['pipe', 'pipe', 'pipe'] })
}

/** A git command in the user's repository at `top`, as the user would run it but on the real
 *  history (no grafts, no replace refs): READ-ONLY calls. */
export function userGit(top: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', top, ...USER_GIT, ...args], { env: userEnv(), encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
}

/** The object format of the repository at `top` (sha1 or sha256). */
export function objectFormat(top: string): 'sha1' | 'sha256' {
  try {
    // an old git prints the option back: only the two formats git has are taken
    return userGit(top, ['rev-parse', '--show-object-format']).trim() === 'sha256' ? 'sha256' : 'sha1'
  } catch {
    return 'sha1'
  }
}

const sanitize = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_').slice(0, 40) || '_'

/** A history copy nothing used for this many days goes, here and on a target; at most so many at the
 *  start of one run, so the first clean-up of a full folder holds no run up. */
export const UNUSED_DAYS = 14
export const UNUSED_PER_RUN = 5

/** The stores no run used for UNUSED_DAYS go, each with its known-strings file; never `own`. Only a
 *  folder named as `openStore` names one. A store's own time is its last use: every run makes a
 *  folder in it (the index of its snapshot), an older release's too. Renamed first, so no run finds
 *  half a store. A clean-up that fails is no fault of the run. */
function unusedGo(cache: string, own: string): void {
  const dir = join(cache, 'history')
  const old = Date.now() - UNUSED_DAYS * 86_400_000
  let n = 0
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const at = join(dir, e.name)
    const name = /^(.+-[0-9a-f]{16})\.git(\.(?:gone\.|new-).+)?$/.exec(e.name)
    if (!e.isDirectory() || at === own || name === null) continue
    const gone = name[2]?.startsWith('.gone.') === true
    try {
      if (!gone && statSync(at).mtimeMs > old) continue
      const to = gone ? at : `${at}.gone.${process.pid}`
      if (!gone) renameSync(at, to)
      if (name[2] === undefined) rmSync(join(cache, 'known', `${name[1]}.json`), { force: true })
      rmSync(to, { recursive: true, force: true })
    } catch {
      continue // another run cleans up too, or it cannot be removed: the others still go
    }
    if (++n >= UNUSED_PER_RUN) return
  }
}

/** The store of the checkout at `top`, under `cache`, made on first use (a bare repository of the
 *  same object format). ONE PER CLONE, which its worktrees share: named after the clone's git folder. PRIVATE, whatever
 *  the umask: `--shared=0600` makes git give every folder it adds 0700 and every file no group or
 *  other bit, and the store's own folder is closed again on every open (an older dvitest made it
 *  with the umask). */
export function openStore(cache: string, top: string): string {
  const common = resolve(top, userGit(top, ['rev-parse', '--git-common-dir']).trim())
  const dir = join(cache, 'history')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  const store = join(dir, `${sanitize(basename(basename(common) === '.git' ? dirname(common) : common).replace(/\.git$/, ''))}-${createHash('sha256').update(common).digest('hex').slice(0, 16)}.git`)
  if (!existsSync(join(store, 'objects'))) {
    const format = objectFormat(top)
    // MADE WHOLE BESIDE IT, then moved in: two runs may make it at once, and two `git init` of one
    // folder fail each other
    const init = (at: string) => execFileSync('git', ['init', '-q', '--bare', '--shared=0600', ...(format === 'sha1' ? [] : [`--object-format=${format}`]), at], { env: ownEnv(), stdio: ['ignore', 'ignore', 'pipe'] })
    const made = mkdtempSync(`${store}.new-`)
    try {
      init(made)
      renameSync(made, store)
    } catch (e) {
      // the other run's store is there: this one's goes. A folder with no repository in it (a set-up that
      // was killed) is filled in place
      if (!existsSync(store)) throw e
      for (let k = 0; !existsSync(join(store, 'objects')); k++) {
        try {
          init(store)
        } catch (e2) {
          // another run fills it now
          if (k >= 20) throw e2
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
        }
      }
    } finally {
      rmSync(made, { recursive: true, force: true })
    }
  }
  chmodSync(store, 0o700)
  const now = new Date()
  utimesSync(store, now, now)
  unusedGo(cache, store)
  return store
}

/** Bring the remote ref's commit `remote` (and its history) into the store, from the user's
 *  repository, by sha: no tag, no other ref. Nothing when the store has it already. THE USER'S GIT
 *  PACKS the objects (`pack-objects`: it reads the repository as every other read of it does, so a
 *  repository it trusts through `safe.directory` is read; no replace ref and no lazy fetch), and
 *  the STORE's git indexes the pack (`index-pack` computes every object's id from its bytes). Only
 *  what is new since the remote sha the store had is packed, when the user's repository still has
 *  that commit. */
export function fetchRemote(store: string, top: string, remote: string): void {
  try {
    ownGit(store, ['cat-file', '-e', `${remote}^{commit}`])
    return
  } catch {
    /* not here yet */
  }
  let old: string | null = null
  try {
    old = ownGit(store, ['rev-parse', '-q', '--verify', 'refs/dvitest/remote^{commit}']).trim() || null
    if (old !== null) userGit(top, ['cat-file', '-e', `${old}^{commit}`])
  } catch {
    old = null
  }
  const dir = mkdtempSync(join(tmpdir(), 'dvitest-pack-'))
  try {
    const pack = join(dir, 'pack')
    const out = openSync(pack, 'w', 0o600)
    let r
    try {
      r = spawnSync('git', ['-C', top, ...USER_GIT, 'pack-objects', '--revs', '--stdout', '-q'], {
        input: `${remote}\n${old === null ? '' : `--not\n${old}\n`}`,
        env: userEnv({ GIT_NO_LAZY_FETCH: '1' }),
        stdio: ['pipe', out, 'pipe'],
        maxBuffer: BIG,
      })
    } finally {
      closeSync(out)
    }
    if (r.error !== undefined || r.status !== 0) throw new Error(`git pack-objects could not pack the remote ref: ${String(r.stderr ?? r.error ?? '').trim().split('\n').pop() ?? r.status}`)
    const inp = openSync(pack, 'r')
    try {
      execFileSync('git', ['--git-dir', store, ...OWN_CONFIG, 'index-pack', '--stdin'], { env: ownEnv(), stdio: [inp, 'ignore', 'pipe'] })
    } finally {
      closeSync(inp)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  try {
    ownGit(store, ['update-ref', 'refs/dvitest/remote', remote])
  } catch {
    // another run sets it now (its lock). The objects are here; the ref only makes the next pack small
  }
  // A SHARED STORE GETS A PACK PER NEW REMOTE SHA and the blobs of every run's snapshot: git's own
  // collection, in the background, when it finds there are many (it keeps what is under 2 weeks old)
  try {
    // (no advice: a background collection writes it into gc.log, and git then starts none for a day)
    ownGit(store, ['-c', 'advice.graftFileDeprecated=false', 'gc', '--auto', '--quiet'])
  } catch {
    /* another collection runs, or it could not: the store works as it is */
  }
}

/** Is `base` an ancestor of `remote` (or `remote` itself) IN THE STORE, by real parents? The store
 *  has no grafts and no replace refs; a commit the store does not have is not. */
export function isAncestor(store: string, base: string, remote: string): boolean {
  try {
    ownGit(store, ['merge-base', '--is-ancestor', base, remote])
    return true
  } catch {
    return false
  }
}

/** Why the history of the checkout at `top` is not one a target can be given as it is here, or
 *  null: a SHALLOW clone (its history stops), a PARTIAL clone (blobs missing), a GRAFTS file, or
 *  REPLACE REFS (each shows a history other than the objects hold). */
export function historyProblem(top: string): string | null {
  let shallow = ''
  try {
    shallow = userGit(top, ['rev-parse', '--is-shallow-repository']).trim()
  } catch {
    /* an old git: no answer */
  }
  if (shallow === 'true') return 'this checkout is a shallow clone: its history stops, and the target needs the history of the remote branch. Fetch the whole history (git fetch --unshallow), or run here.'
  const partial = partialClone(top)
  if (partial !== null) {
    return `this checkout is a partial clone (${partial}): the send check needs every blob of the remote branch's history to know what is shared already, and a partial clone does not have them. Use a full clone, or run here.`
  }
  let common = ''
  try {
    common = resolve(top, userGit(top, ['rev-parse', '--git-common-dir']).trim())
  } catch {
    /* no answer: no grafts file to find */
  }
  const own = process.env.GIT_GRAFT_FILE
  if ((common !== '' && existsSync(join(common, 'info', 'grafts'))) || (own !== undefined && own !== '' && own !== '/dev/null' && existsSync(own))) {
    return 'this checkout has a grafts file (info/grafts, or GIT_GRAFT_FILE): it changes which commits git sees as parents, so what a merge base is here is not what it is on the remote. Remove the grafts file, or run here.'
  }
  let replace = ''
  try {
    replace = userGit(top, ['for-each-ref', '--count=1', '--format=%(refname)', 'refs/replace/']).trim()
  } catch {
    /* no answer */
  }
  if (replace !== '') return 'this checkout has replace refs (refs/replace/): they show other objects than the ones the history holds. Remove them (git replace -d), or run here.'
  return null
}

/** Why the checkout at `top` cannot give the store every blob of the remote ref's history, or null:
 *  a PARTIAL clone (its missing blobs are not sent by upload-pack, and the known set needs them). */
export function partialClone(top: string): string | null {
  const get = (args: string[]): string => {
    try {
      return userGit(top, ['config', ...args]).trim()
    } catch {
      return ''
    }
  }
  const ext = get(['--get', 'extensions.partialClone'])
  if (ext !== '') return `extensions.partialClone=${ext}`
  for (const line of get(['--get-regexp', '^remote\\..*\\.promisor$']).split('\n')) {
    const [key, value] = line.split(' ')
    if (key !== undefined && key !== '' && /^(true|yes|on|1)$/i.test(value ?? 'true')) return `${key}=${value ?? 'true'}`
  }
  return null
}

/** The user's repository at `top` (its config and `info/attributes`) with the stage `root` as its
 *  work tree; `objects`: the object folder git writes into. */
function userRepoEnv(top: string, root: string, objects?: string): NodeJS.ProcessEnv {
  const gitDir = userGit(top, ['rev-parse', '--absolute-git-dir']).trim()
  return userEnv({ GIT_DIR: gitDir, GIT_WORK_TREE: root, ...(objects === undefined ? {} : { GIT_OBJECT_DIRECTORY: objects }) })
}

/** The `filter` attribute of each of `rels` in the stage `root`, where it names a filter (not set,
 *  unset or unspecified are left out). */
export function filterAttrs(top: string, root: string, rels: readonly string[]): Map<string, string> {
  const out = new Map<string, string>()
  if (rels.length === 0) return out
  const res = execFileSync('git', [...USER_GIT, 'check-attr', '-z', '--stdin', 'filter'], { cwd: root, env: userRepoEnv(top, root), input: `${rels.join('\0')}\0`, encoding: 'utf8', maxBuffer: BIG, stdio: ['pipe', 'pipe', 'pipe'] }).split('\0')
  for (let i = 0; i + 2 < res.length; i += 3) {
    const v = res[i + 2]!
    if (v !== 'unspecified' && v !== 'unset' && v !== 'set') out.set(res[i]!, v)
  }
  return out
}

/** A folder of the run's own for the objects it writes before the scan has passed. */
export const runObjects = (): string => mkdtempSync(join(tmpdir(), 'dvitest-objects-'))

/** Copy the loose objects of the run's folder `objects` into the store (after the scan passed). */
export function keepObjects(objects: string, store: string): void {
  for (const fan of readdirSync(objects)) {
    if (!/^[0-9a-f]{2}$/.test(fan)) continue
    const into = join(store, 'objects', fan)
    mkdirSync(into, { recursive: true, mode: 0o700 })
    for (const rest of readdirSync(join(objects, fan))) {
      // one that is there is made new again: the collection takes a blob nothing holds once it is old
      try {
        const now = new Date()
        utimesSync(join(into, rest), now, now)
      } catch {
        // WHOLE, OR NOT THERE: another worktree's run may send the same content now, and a killed one leaves
        // no half object under its name (git's own name for a half one, which its collection removes)
        const half = join(into, `tmp_obj_${process.pid}_${rest.slice(0, 12)}`)
        copyFileSync(join(objects, fan, rest), half)
        renameSync(half, join(into, rest))
      }
    }
  }
}

/** THE BLOB IDS OF FILES `rels` OF THE STAGE `root` THE WAY GIT WOULD STORE THEM (filters and eol
 *  rules applied), written into `objects` (the run's own folder, never the store). The user's
 *  repository gives the config and its `info/attributes`; the stage gives the `.gitattributes` and
 *  the bytes. */
export function storedIds(top: string, root: string, objects: string, rels: readonly string[]): Map<string, string> {
  const out = new Map<string, string>()
  if (rels.length === 0) return out
  const env = userRepoEnv(top, root, objects)
  // safecrlf would stop on a file whose line ends do not convert back: the id is what is asked
  const cmd = [...USER_GIT, '-c', 'core.safecrlf=false', 'hash-object', '-w']
  // `--stdin-paths` reads a line (a carriage return before its end is dropped), and unquotes one
  // that starts with a quote: a name with a line end or a carriage return, or that starts with a
  // quote, goes one by one
  const odd = (r: string) => /[\r\n]/.test(r) || r.startsWith('"')
  const plain = rels.filter((r) => !odd(r))
  if (plain.length > 0) {
    const ids = execFileSync('git', [...cmd, '--stdin-paths'], { cwd: root, env, input: `${plain.join('\n')}\n`, encoding: 'utf8', maxBuffer: BIG, stdio: ['pipe', 'pipe', 'pipe'] })
      .split('\n')
      .filter(Boolean)
    if (ids.length !== plain.length) throw new Error('git hash-object gave a short answer')
    plain.forEach((r, i) => out.set(r, ids[i]!))
  }
  for (const r of rels.filter(odd)) {
    out.set(r, execFileSync('git', [...cmd, `--path=${r}`, '--stdin'], { cwd: root, env, input: readFileSync(join(root, r)), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim())
  }
  return out
}
