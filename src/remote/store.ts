// THE HISTORY STORE: a bare repository dvitest owns, in its cache folder, one per checkout. The
// history a target gets is pushed FROM HERE, never from the user's repository: a push from the
// user's repository reads that repository and its config (its hooks, `push.followTags` and every
// tag it would follow, `remote.*` and `url.*` rules, notes and replace refs, a credential helper,
// `push.gpgSign`), and none of that may decide what leaves.
//
// What the store holds: the remote ref's sha (fetched from the user's repository by sha, with no
// tags, run IN the store, so no hook or config of the user's repository runs; the fetch is
// incremental after the first), the blobs of the run's snapshot, and the snapshot commits. Every
// command dvitest runs in the store has the user's global and system config shut out, no git
// variable of this process, and no hook (`OWN_CONFIG`).
//
// THE ONE STEP THAT READS THE USER'S CONFIG: the blob id of a changed file "the way git would store
// it" (`storedIds`): `git hash-object` with the user's repository as GIT_DIR (its config and its
// `info/attributes`), the staged copy as its work tree (the `.gitattributes` that are sent), and the
// STORE as its object folder. So a clean filter or an eol rule of the user's applies (an LFS
// pointer, CRLF to LF), and nothing is written into the user's `.git`. A clean filter is a command
// the user configured; it runs here as it runs on `git add`.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'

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

/** This process's environment with none of git's own variables, the user's global and system git
 *  config shut out, no prompt, and no replace refs; then `extra`. */
export function ownEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_')) env[k] = v
  return { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', ...extra }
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

/** A git command in the user's repository at `top`, as the user would run it: READ-ONLY calls. */
export function userGit(top: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', top, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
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

/** The store of the checkout at `top`, under `cache`, made on first use (a bare repository of the
 *  same object format). One per checkout: named after the checkout's git folder. */
export function openStore(cache: string, top: string): string {
  const common = resolve(top, userGit(top, ['rev-parse', '--git-common-dir']).trim())
  const dir = join(cache, 'history')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const store = join(dir, `${sanitize(basename(top))}-${createHash('sha256').update(common).digest('hex').slice(0, 16)}.git`)
  if (!existsSync(join(store, 'objects'))) {
    const format = objectFormat(top)
    execFileSync('git', ['init', '-q', '--bare', ...(format === 'sha1' ? [] : [`--object-format=${format}`]), store], { env: ownEnv(), stdio: ['ignore', 'ignore', 'pipe'] })
  }
  return store
}

/** Bring the remote ref's commit `remote` (and its history) into the store, from the user's
 *  repository, by sha: no tag, no other ref. Nothing when the store has it already. */
export function fetchRemote(store: string, top: string, remote: string): void {
  try {
    ownGit(store, ['cat-file', '-e', `${remote}^{commit}`])
    return
  } catch {
    /* not here yet */
  }
  ownGit(store, ['fetch', '-q', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', top, `+${remote}:refs/dvitest/remote`])
}

/** The variables that point git at a repository: they are set by the call that means them. */
const REPO_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_PREFIX']

/** THE BLOB IDS OF FILES `rels` OF THE STAGE `root` THE WAY GIT WOULD STORE THEM (filters and eol
 *  rules applied), written into the store. The user's repository gives the config and its
 *  `info/attributes`; the stage gives the `.gitattributes` and the bytes. */
export function storedIds(top: string, root: string, store: string, rels: readonly string[]): Map<string, string> {
  const out = new Map<string, string>()
  if (rels.length === 0) return out
  const gitDir = userGit(top, ['rev-parse', '--absolute-git-dir']).trim()
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) if (!REPO_VARS.includes(k)) env[k] = v
  Object.assign(env, { GIT_DIR: gitDir, GIT_WORK_TREE: root, GIT_OBJECT_DIRECTORY: join(store, 'objects') })
  // safecrlf would stop on a file whose line ends do not convert back: the id is what is asked
  const cmd = ['-c', 'core.safecrlf=false', 'hash-object', '-w']
  // `--stdin-paths` reads a line, and unquotes one that starts with a quote: those go one by one
  const odd = (r: string) => r.includes('\n') || r.startsWith('"')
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
