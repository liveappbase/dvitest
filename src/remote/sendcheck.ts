// THE SEND CHECK, on the sending side, before any transport call: ONE list of what is sent, the
// copy of exactly that list a transport sends, the scan of that copy, and the one commit a target
// gets as its history.
//
// SEND EXACTLY WHAT IS SCANNED, HISTORY INCLUDED. `listSend` makes the ONE list from git: the
// tracked files that are in the tree (a deleted file is not sent) and the untracked files git does
// not ignore. `stageSend` copies exactly those files into a folder of their own (a link as a link,
// never what it points to), and every transport sends THAT folder and nothing else; `scanSend`
// reads the copies, so what is scanned is what is sent, byte for byte. THE HISTORY a target gets
// is the history that is on the remote branch already, plus ONE snapshot commit made from the
// staged copies (`snapshotOf`): no commit that is not pushed, and no object the scan did not
// read, ever leaves.
//
// WHAT IS SCANNED is decided FROM THE STAGED COPY (a file written after the list was made is
// scanned as it was copied): every copy whose content differs from the blob at the same path in
// the merge base of HEAD and the default branch's remote ref (a commit not pushed yet, what is
// staged, changed, marked assume-unchanged or skip-worktree, and every untracked file). A file
// with a credential-like NAME, or whose CONTENT matches a secret pattern, keeps the run here: the
// line names the file and the rule, never the value. A copy equal to the blob on the remote
// branch is shared already, and is not scanned. With NO remote ref, or no history in common with
// it, EVERY file is scanned, committed ones too, and the snapshot has no parent.
//
// THE SNAPSHOT: the staged copies as a tree, written through an index file of its own (the
// user's index, refs and work tree are not touched; blobs go into the repository's own object
// store, and only blobs the scan read, or blobs that are on the remote branch already), committed
// with the merge base as its parent by a FIXED identity (dvitest <dvitest@localhost>), its message
// naming the base. A tree equal to the merge base's is sent as the merge base itself.
//
// A NESTED git repository or a SUBMODULE that git does not ignore keeps the run here too (v1): git
// does not list the files inside one, so they could be neither scanned nor sent as listed. One
// inside an ignored folder is ignored with that folder, and is not sent.
//
// A LINK is scanned by its own text (where it points), never by what it points to. A file too big
// to scan is a finding too: what is not read is not known to be clean. A file whose bytes show
// UTF-16 (a byte order mark, or NUL bytes) is scanned as UTF-16 text too.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readlinkSync, readSync, rmSync, symlinkSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

export interface Finding {
  /** The file, relative to the top of the tree. */
  file: string
  /** Which rule found it: `name: <pattern>` or `content: <pattern name>`. Never a value. */
  rule: string
}

/** The one list of what a run sends. */
export interface SendList {
  top: string
  /** Every file that is sent, relative to `top`: tracked files in the tree, and untracked files
   *  git does not ignore. Links are files here (sent as links). */
  files: string[]
  /** Nested git repositories and submodules git does not ignore: a run with one stays here. */
  nested: string[]
  /** The commit the staged copies are compared with: the merge base of HEAD and the remote
   *  branch. Null: every file is scanned (no remote branch, or no history in common with it). */
  base: string | null
  /** What `base` is: the merge base, no remote branch (`no-remote`), or no common history
   *  (`none`). */
  since: 'merge-base' | 'no-remote' | 'none'
  /** A `.rtestignore` at the top: the rtest transport sends less than the list. */
  rtestignore: boolean
}

/** The list, staged into `dir`, what the scan of the staged copies found, and the commit a target
 *  gets as HEAD. */
export interface SendSet extends SendList {
  dir: string
  /** The files whose staged copy is not on the remote branch: the ones scanned. */
  scan: string[]
  findings: Finding[]
  /** The commit a target gets as HEAD: the snapshot of the staged copies (or the merge base,
   *  when the tree is the same). Null when nothing may be sent (a finding, a nested repository). */
  snapshot: string | null
}

/** File names that are credentials by their name. */
export const DENY_NAMES: readonly [string, RegExp][] = [
  ['.env', /^\.env$/],
  ['.env.*', /^\.env\..+/],
  ['*.pem', /\.pem$/i],
  ['*.key', /\.key$/i],
  ['*.p12', /\.p12$/i],
  ['*.pfx', /\.pfx$/i],
  ['id_rsa*', /^id_rsa/],
  ['id_ed25519*', /^id_ed25519/],
  ['id_ecdsa*', /^id_ecdsa/],
  ['.npmrc', /^\.npmrc$/],
  ['.netrc', /^\.netrc$/],
  ['.pgpass', /^\.pgpass$/],
  ['credentials*', /^credentials/i],
  ['*secret*', /secret/i],
  ['*token*', /token/i],
]

/** Content that is a credential by its shape. */
export const SECRET_PATTERNS: readonly [string, RegExp][] = [
  ['private key block', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----/],
  ['GitHub token', /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/],
  ['GitLab token', /\bglpat-[A-Za-z0-9_-]{20,}\b/],
  ['AWS access key id', /\b(AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['Slack token', /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/],
  ['Slack webhook', /hooks\.slack\.com\/services\/[A-Za-z0-9/]{20,}/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['Stripe key', /\b[sr]k_live_[0-9A-Za-z]{20,}\b/],
  ['npm token', /\bnpm_[A-Za-z0-9]{36}\b/],
  ['API key (sk-)', /\bsk-(ant-|proj-)?[A-Za-z0-9_-]{32,}\b/],
  ['JSON web token', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ['credential in a URL', /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s:@]{6,}@[^/\s]+/i],
  // the key may be in quotes (`"password": "..."`, a JSON or Python mapping)
  ['assigned secret', /\b[A-Za-z0-9_]*(SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY)[A-Za-z0-9_]*["']?\s*[:=]\s*['"]?[A-Za-z0-9/+_.=-]{16,}/i],
]

/** A file is scanned up to this size; a bigger one is a finding. */
export const SCAN_MAX_BYTES = 8 * 1024 * 1024

function git(top: string, args: string[]): string {
  return execFileSync('git', ['-C', top, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
}

const z = (out: string) => out.split('\0').filter((p) => p !== '')

/** THE ONE LIST. Throws only when git cannot list the tree. `remote` is the sha of the default
 *  branch's remote ref, or null when there is none. */
export function listSend(top: string, remote: string | null): SendList {
  const modes = new Map<string, string>()
  for (const e of z(git(top, ['ls-files', '-z', '-s']))) {
    const tab = e.indexOf('\t')
    modes.set(e.slice(tab + 1), e.slice(0, e.indexOf(' ')))
  }
  const others = z(git(top, ['ls-files', '-z', '--others', '--exclude-standard']))
  const nested: string[] = []
  const candidates = new Set<string>()
  for (const [p, mode] of modes) {
    if (mode === '160000') nested.push(p)
    else candidates.add(p)
  }
  for (const p of others) {
    // git lists a nested repository as its folder, and none of its files
    if (p.endsWith('/')) nested.push(p.slice(0, -1))
    else candidates.add(p)
  }
  // in the tree: not deleted, a file or a link, and no link on the way to it (git reads a path
  // through a link as deleted; a copy through it would send what the link points to)
  const viaLink = new Map<string, boolean>()
  const throughLink = (rel: string): boolean => {
    const d = dirname(rel)
    if (d === '.' || d === '') return false
    let v = viaLink.get(d)
    if (v === undefined) {
      try {
        v = throughLink(d) || lstatSync(join(top, d)).isSymbolicLink()
      } catch {
        v = true
      }
      viaLink.set(d, v)
    }
    return v
  }
  const files = [...candidates]
    .filter((rel) => {
      if (throughLink(rel)) return false
      try {
        const st = lstatSync(join(top, rel))
        return st.isFile() || st.isSymbolicLink()
      } catch {
        return false
      }
    })
    .sort()
  let since: SendList['since'] = 'no-remote'
  let base: string | null = null
  if (remote !== null) {
    try {
      base = git(top, ['merge-base', 'HEAD', remote]).trim()
      since = 'merge-base'
    } catch {
      since = 'none'
    }
  }
  return { top, files, nested: nested.sort(), base, since, rtestignore: existsSync(join(top, '.rtestignore')) }
}

/** Copy exactly the list into `dir`: a link as a link, a file with its mode and time. Returns the
 *  files copied (a file gone since the list was made is not). */
export function stageSend(list: SendList, dir: string): string[] {
  const done: string[] = []
  for (const rel of list.files) {
    const from = join(list.top, rel)
    const to = join(dir, rel)
    try {
      const st = lstatSync(from)
      mkdirSync(dirname(to), { recursive: true })
      if (st.isSymbolicLink()) symlinkSync(readlinkSync(from), to)
      else if (st.isFile()) {
        copyFileSync(from, to, constants.COPYFILE_FICLONE)
        utimesSync(to, st.atime, st.mtime)
      } else continue
      done.push(rel)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }
  }
  return done
}

function readAll(path: string, size: number): Buffer {
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(size)
    let off = 0
    while (off < size) {
      const n = readSync(fd, buf, off, size - off, off)
      if (n === 0) break
      off += n
    }
    return buf.subarray(0, off)
  } finally {
    closeSync(fd)
  }
}

function contentRule(text: string): string | null {
  for (const [name, re] of SECRET_PATTERNS) if (re.test(text)) return `content: ${name}`
  return null
}

/** The texts of a file's bytes: latin1 (every byte as one character), and, when the bytes show
 *  UTF-16 (a byte order mark, or NUL bytes), UTF-16 in both byte orders and both alignments. */
function textsOf(buf: Buffer): string[] {
  const out = [buf.toString('latin1')]
  const bom = buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))
  if (bom || buf.includes(0)) {
    for (const off of [0, 1]) {
      const part = buf.subarray(off, off + ((buf.length - off) & ~1))
      out.push(part.toString('utf16le'), Buffer.from(part).swap16().toString('utf16le'))
    }
  }
  return out
}

function bytesRule(buf: Buffer): string | null {
  for (const text of textsOf(buf)) {
    const rule = contentRule(text)
    if (rule !== null) return rule
  }
  return null
}

/** One staged copy as git keeps it: its mode, and the id of its blob. */
interface Entry {
  rel: string
  mode: '100644' | '100755' | '120000'
  sha: string
}

/** The object format of the repository at `top` (sha1 or sha256). */
function objectFormat(top: string): string {
  try {
    // an old git prints the option back: only the two formats git has are taken
    return git(top, ['rev-parse', '--show-object-format']).trim() === 'sha256' ? 'sha256' : 'sha1'
  } catch {
    return 'sha1'
  }
}

const blobId = (format: string, bytes: Buffer) => createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest('hex')

/** The blob id of the file at `path` of `size` bytes, read a piece at a time (any size). */
function fileBlobId(format: string, path: string, size: number): string {
  const h = createHash(format).update(`blob ${size}\0`)
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(Math.min(size, 1024 * 1024) || 1)
    let off = 0
    while (off < size) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, size - off), off)
      if (n === 0) throw new Error(`${path} got shorter while it was read`)
      h.update(buf.subarray(0, n))
      off += n
    }
  } finally {
    closeSync(fd)
  }
  return h.digest('hex')
}

/** What the staged copies are as git blobs, read from `root` (no filter: the bytes as sent). */
function entriesOf(list: Pick<SendList, 'top' | 'files'>, root: string): Entry[] {
  const format = objectFormat(list.top)
  const out: Entry[] = []
  for (const rel of list.files) {
    const path = join(root, rel)
    let st
    try {
      st = lstatSync(path)
    } catch {
      continue
    }
    if (st.isSymbolicLink()) out.push({ rel, mode: '120000', sha: blobId(format, Buffer.from(readlinkSync(path, 'buffer'))) })
    else if (st.isFile()) out.push({ rel, mode: (st.mode & 0o111) !== 0 ? '100755' : '100644', sha: fileBlobId(format, path, st.size) })
  }
  return out
}

/** The blobs of the tree of commit `base`, by path. */
function treeOf(top: string, base: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const e of z(git(top, ['ls-tree', '-r', '-z', '--full-tree', base]))) {
    const tab = e.indexOf('\t')
    const [, type, sha] = e.slice(0, tab).split(' ')
    if (type === 'blob') out.set(e.slice(tab + 1), sha!)
  }
  return out
}

/** The staged copies whose content is not on the remote branch: decided FROM THE COPIES. */
function staged(list: Pick<SendList, 'top' | 'files' | 'base'>, root: string): { entries: Entry[]; scan: string[] } {
  const entries = entriesOf(list, root)
  const at = list.base === null ? new Map<string, string>() : treeOf(list.top, list.base)
  return { entries, scan: entries.filter((e) => at.get(e.rel) !== e.sha).map((e) => e.rel) }
}

/** The findings of the files `scan`, read from `root` (the staged copy). */
function scanFiles(scan: readonly string[], root: string): Finding[] {
  const findings: Finding[] = []
  for (const rel of scan) {
    const byName = DENY_NAMES.find(([, re]) => re.test(basename(rel)))
    if (byName !== undefined) {
      findings.push({ file: rel, rule: `name: ${byName[0]}` })
      continue
    }
    const path = join(root, rel)
    let rule: string | null = null
    try {
      const st = lstatSync(path)
      if (st.isSymbolicLink()) rule = bytesRule(Buffer.from(readlinkSync(path, 'buffer')))
      else if (st.isFile()) rule = st.size > SCAN_MAX_BYTES ? `content: too big to scan (over ${SCAN_MAX_BYTES / 1024 / 1024} MB)` : bytesRule(readAll(path, st.size))
    } catch {
      rule = 'content: could not be read'
    }
    if (rule !== null) findings.push({ file: rel, rule })
  }
  return findings
}

/** The findings of the staged copies in `root` whose content is not on the remote branch. */
export function scanSend(list: Pick<SendList, 'top' | 'files' | 'base'>, root: string): Finding[] {
  return scanFiles(staged(list, root).scan, root)
}

export const SNAPSHOT_NAME = 'dvitest'
export const SNAPSHOT_EMAIL = 'dvitest@localhost'

/** THE SNAPSHOT: the staged copies as one commit on top of the merge base (none: no parent).
 *  The blobs the scan read are written into the repository's object store first; every other
 *  blob is the merge base's own. Throws when git cannot make it. */
export function snapshotOf(list: Pick<SendList, 'top' | 'base'>, root: string, entries: readonly Entry[], scan: readonly string[]): string {
  const top = list.top
  const changed = new Set(scan)
  // the blobs that are not on the remote branch, from the copies, unfiltered: the bytes as sent
  const files = entries.filter((e) => changed.has(e.rel) && e.mode !== '120000')
  const plain = files.filter((e) => !e.rel.includes('\n'))
  if (plain.length > 0) {
    const ids = execFileSync('git', ['-C', top, 'hash-object', '-w', '--no-filters', '--stdin-paths'], {
      input: plain.map((e) => join(root, e.rel)).join('\n') + '\n',
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'ignore'],
    })
      .split('\n')
      .filter(Boolean)
    plain.forEach((e, i) => {
      if (ids[i] !== e.sha) throw new Error(`the blob of ${e.rel} changed while it was written`)
    })
  }
  for (const e of entries.filter((x) => changed.has(x.rel) && (x.mode === '120000' || x.rel.includes('\n')))) {
    const bytes = e.mode === '120000' ? Buffer.from(readlinkSync(join(root, e.rel), 'buffer')) : readFileSync(join(root, e.rel))
    const id = execFileSync('git', ['-C', top, 'hash-object', '-w', '--no-filters', '--stdin'], { input: bytes, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] }).trim()
    if (id !== e.sha) throw new Error(`the blob of ${e.rel} changed while it was written`)
  }
  // the tree, through an index of its own: the user's index is not touched
  const tmp = mkdtempSync(join(tmpdir(), 'dvitest-index-'))
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(tmp, 'index') }
    execFileSync('git', ['-C', top, 'update-index', '--add', '-z', '--index-info'], {
      env,
      input: entries.map((e) => `${e.mode} ${e.sha}\t${e.rel}\0`).join(''),
      stdio: ['pipe', 'ignore', 'ignore'],
    })
    const tree = execFileSync('git', ['-C', top, 'write-tree'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    if (list.base !== null && git(top, ['rev-parse', `${list.base}^{tree}`]).trim() === tree) return list.base
    const who = { GIT_AUTHOR_NAME: SNAPSHOT_NAME, GIT_AUTHOR_EMAIL: SNAPSHOT_EMAIL, GIT_COMMITTER_NAME: SNAPSHOT_NAME, GIT_COMMITTER_EMAIL: SNAPSHOT_EMAIL }
    const message = `dvitest snapshot: the scanned tree this run sent\n\nbase: ${list.base ?? 'none (no remote branch in common)'}\n`
    return execFileSync('git', ['-C', top, 'commit-tree', '--no-gpg-sign', tree, ...(list.base === null ? [] : ['-p', list.base]), '-m', message], {
      env: { ...process.env, ...who },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

/** The one list of `top`, staged into `dir`, scanned there, and, when clean, its snapshot. With a
 *  nested repository nothing is staged or scanned: the run stays here. Throws only when git cannot
 *  list the tree or make the snapshot. */
export function prepareSend(top: string, remote: string | null, dir: string): SendSet {
  const list = listSend(top, remote)
  if (list.nested.length > 0) return { ...list, dir, scan: [], findings: [], snapshot: null }
  const files = stageSend(list, dir)
  const sent = { ...list, files }
  const { entries, scan } = staged(sent, dir)
  const findings = scanFiles(scan, dir)
  const snapshot = findings.length > 0 ? null : snapshotOf(sent, dir, entries, scan)
  return { ...sent, dir, scan, findings, snapshot }
}

/** The variables whose VALUE looks like a credential: names and rules, never a value. */
export function scanValues(pairs: readonly (readonly [string, string])[]): { name: string; rule: string }[] {
  const out: { name: string; rule: string }[] = []
  for (const [name, value] of pairs) {
    const rule = contentRule(value)
    if (rule !== null && !out.some((o) => o.name === name)) out.push({ name, rule })
  }
  return out
}
