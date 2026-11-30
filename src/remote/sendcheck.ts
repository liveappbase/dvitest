// THE SEND CHECK, on the sending side, before any transport call: ONE list of what is sent, the
// copy of exactly that list a transport sends, and the scan of that copy.
//
// SEND EXACTLY WHAT IS SCANNED. `listSend` makes the ONE list from git: the tracked files that are
// in the tree (a deleted file is not sent) and the untracked files git does not ignore. `stageSend`
// copies exactly those files into a folder of their own (a link as a link, never what it points
// to), and every transport sends THAT folder and nothing else; `scanSend` reads the copies, so
// what is scanned is what is sent, byte for byte.
//
// WHAT IS SCANNED: every sent file whose content is NOT on the remote branch already: what
// differs from the merge base of HEAD and the default branch's remote ref (a commit not pushed
// yet included), what is staged or changed in the tree, and every untracked file. A file with a
// credential-like NAME, or whose CONTENT matches a secret pattern, keeps the run here: the line
// names the file and the rule, never the value. A file that is on the remote branch already is
// shared already, and is not scanned. With no remote ref, what differs from HEAD is scanned, and
// the caller says so.
//
// A NESTED git repository or a SUBMODULE that git does not ignore keeps the run here too (v1): git
// does not list the files inside one, so they could be neither scanned nor sent as listed. One
// inside an ignored folder is ignored with that folder, and is not sent.
//
// A LINK is scanned by its own text (where it points), never by what it points to. A file too big
// to scan is a finding too: what is not read is not known to be clean.
import { execFileSync } from 'node:child_process'
import { closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readlinkSync, readSync, symlinkSync, utimesSync } from 'node:fs'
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
  /** The files of `files` whose content is not on the remote branch: the ones scanned. */
  scan: string[]
  /** Nested git repositories and submodules git does not ignore: a run with one stays here. */
  nested: string[]
  /** What `scan` was compared with: the merge base with the remote branch, HEAD (no remote
   *  branch), or nothing (no common history: every file is scanned). */
  since: 'merge-base' | 'head' | 'none'
  /** A `.rtestignore` at the top: the rtest transport sends less than the list. */
  rtestignore: boolean
}

/** The list, staged into `dir`, and what the scan of the staged copies found. */
export interface SendSet extends SendList {
  dir: string
  findings: Finding[]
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
  ['assigned secret', /\b[A-Za-z0-9_]*(SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY)[A-Za-z0-9_]*\s*[:=]\s*['"]?[A-Za-z0-9/+_.=-]{16,}/i],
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
  let since: SendList['since'] = 'head'
  let base = 'HEAD'
  if (remote !== null) {
    try {
      base = git(top, ['merge-base', 'HEAD', remote]).trim()
      since = 'merge-base'
    } catch {
      since = 'none'
    }
  }
  const untracked = new Set(others)
  let scan: string[]
  if (since === 'none') scan = files
  else {
    // the tree against the base: what is committed since, staged, or changed (diff-index writes
    // no index)
    const changed = new Set(z(git(top, ['diff-index', '-z', '--name-only', '--no-renames', base, '--'])))
    // a file git is told not to look at (assume-unchanged: a lower-case tag; skip-worktree: S)
    // may hold anything: it is scanned too
    for (const e of z(git(top, ['ls-files', '-z', '-v']))) if (/^[a-zS] /.test(e)) changed.add(e.slice(2))
    scan = files.filter((f) => changed.has(f) || untracked.has(f))
  }
  return { top, files, scan, nested: nested.sort(), since, rtestignore: existsSync(join(top, '.rtestignore')) }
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

function readAll(path: string, size: number): string {
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(size)
    let off = 0
    while (off < size) {
      const n = readSync(fd, buf, off, size - off, off)
      if (n === 0) break
      off += n
    }
    return buf.subarray(0, off).toString('latin1')
  } finally {
    closeSync(fd)
  }
}

function contentRule(text: string): string | null {
  for (const [name, re] of SECRET_PATTERNS) if (re.test(text)) return `content: ${name}`
  return null
}

/** The findings of the files of `list.scan`, read from `root` (the staged copy). */
export function scanSend(list: Pick<SendList, 'scan'>, root: string): Finding[] {
  const findings: Finding[] = []
  for (const rel of list.scan) {
    const byName = DENY_NAMES.find(([, re]) => re.test(basename(rel)))
    if (byName !== undefined) {
      findings.push({ file: rel, rule: `name: ${byName[0]}` })
      continue
    }
    const path = join(root, rel)
    let rule: string | null = null
    try {
      const st = lstatSync(path)
      if (st.isSymbolicLink()) rule = contentRule(readlinkSync(path, 'latin1'))
      else if (st.isFile()) rule = st.size > SCAN_MAX_BYTES ? `content: too big to scan (over ${SCAN_MAX_BYTES / 1024 / 1024} MB)` : contentRule(readAll(path, st.size))
    } catch {
      rule = 'content: could not be read'
    }
    if (rule !== null) findings.push({ file: rel, rule })
  }
  return findings
}

/** The one list of `top`, staged into `dir` and scanned there. With a nested repository nothing
 *  is staged or scanned: the run stays here. Throws only when git cannot list the tree. */
export function prepareSend(top: string, remote: string | null, dir: string): SendSet {
  const list = listSend(top, remote)
  if (list.nested.length > 0) return { ...list, dir, findings: [] }
  const files = stageSend(list, dir)
  const sent = new Set(files)
  const staged = { ...list, files, scan: list.scan.filter((f) => sent.has(f)) }
  return { ...staged, dir, findings: scanSend(staged, dir) }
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
