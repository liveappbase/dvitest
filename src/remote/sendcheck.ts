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
// WHAT IS SCANNED is decided FROM THE RAW BYTES OF THE STAGED COPY, the bytes a transport sends (a
// file written after the list was made is scanned as it was copied): every copy whose raw bytes,
// as a blob, differ from the blob at the same path in the merge base of HEAD and the default
// branch's remote ref (a commit not pushed yet, what is staged, changed, marked assume-unchanged or
// skip-worktree, and every untracked file). Never from the way git would STORE it: a clean filter
// (git-crypt, a redacting filter) can map a working copy that holds a new secret onto the base
// blob, and the raw copy is what leaves. A CRLF checkout of a fixture is scanned, and its matches
// are known. ONE NAMED EXEMPTION: a VERIFIED Git LFS pointer — the base blob is a pointer (spec v1)
// whose oid is the sha256 of the raw bytes and whose size is theirs — is the remote's own object,
// and is not scanned; nothing else is. A file with a credential-like NAME keeps the run here, and
// its bytes get no PATTERN scan (they are still read, to stage them). The name rules read the
// basename only: a folder's name does not count. ONE NARROW CASE: a doc file does not meet the three
// wildcard rules (`credentials*`, `*secret*`, `*token*`) and gets the pattern scan, as any file with
// no name hit does. A doc file is a REGULAR file (a link keeps every rule) whose name has ONE
// extension, a doc one (`.md`, `.mdx`, `.rst`, `.adoc`, any case: `credentials.json.md` is not one),
// that no other name rule meets in any case (`ID_RSA-token.MD` is not one), and whose bytes are
// valid UTF-8 and hold no NUL byte (one over the size limit is a finding before it is read). THE
// RISK, ACCEPTED: a value in a shape no pattern knows (in backticks, in a table cell) in such a doc
// now leaves, as it already did from a doc with any other name. THE SAME CASE FOR A SOURCE FILE ON
// THE BASE: a source file (`sourceName`: its last extension a source one, no data or config
// extension inside, no other name rule met in any case) that the merge base holds at the same path
// as a REGULAR file that is not an LFS pointer meets the wildcard rules only as a doc does: the
// remote's history has that name already. A new file, a link, a path the base holds as a link or a
// pointer, and a data or config file (a filled-in template is what the name rule is for) keep every
// rule. THE RISK, ACCEPTED: a value in a shape no pattern knows, in such a source file, now leaves,
// as it already did from a source file with any other name. AN ENV TEMPLATE ON THE BASE: a file
// named `.env.example`, `.env.sample`, `.env.template` or `.env.dist` (any case) that the merge base
// holds the same way is not stopped by the `.env.*` rule when its bytes are text; a line the base
// copy does not have that sets a value of 16 or more characters is a finding (`template value`),
// whatever its key, so a real `.env` copied over the template stays. A new template, a link and
// other `.env.*` names keep the rule. A VALUE THAT IS CODE: in a source file's text (`sourceName`,
// any path, and text bytes) an `assigned secret` match is not one when its key is a code name (a
// lower case letter in it), the text before it on its line has no comment mark and no quote, and its
// value is unquoted names joined by dots (`said.value.replace`) or a name followed by `(`, with no
// part that reads as random or starts like a JWT (`codeValue`). It only leaves matches out, so the
// known set (read with no such case) covers what is left. THE RISK, ACCEPTED: such a line inside a
// string or a comment that began on an earlier line (a template literal, a docstring) is read as
// code. Missed in every file, as before: a value in backticks, a prefixed string (`f"..."`,
// `@"..."`, `r#"..."#`) and `:=`. The CONTENT of every other file is
// read whole, and EVERY match of every pattern is checked: a matched string that is
// KNOWN (in some blob reachable from the remote ref: known.ts, sha256 hashes only) is shared
// already; a NEW one keeps the run here. When a filter makes the stored blob differ from the raw
// bytes, the stored blob (which goes as history) is scanned too. The line names the file and the
// rule, never the value. With NO remote ref every match counts; with no history in common with
// it, every file is scanned, committed ones too, and the snapshot has no parent.
//
// A PATH WITH A `filter` ATTRIBUTE OTHER THAN `lfs` keeps the run here, whatever it holds: its
// owner marked it special (git-crypt, a redacting filter), and its plain text, which a transport
// would send, may hold a secret in a form no pattern knows. The line names the path and the
// attribute, never content.
//
// A PARTIAL CLONE keeps the run here, and the line says so: the known set needs every blob of the
// remote ref's history, and a partial clone does not have them.
//
// In a remote run the filter attribute, a nested repository and the history (partial, shallow,
// grafts, replace refs) are items of THE SUPPORTED SHAPE (shape.ts), decided before anything is
// staged; `scanStaged` is the scan after it. Its guard: a merge base that is not an ancestor of the
// remote sha in the store, by real parents, stops the check with nothing scanned or kept.
//
// THE SNAPSHOT is made IN THE HISTORY STORE dvitest owns (store.ts), never in the user's
// repository, and only after the scan passed: the staged copies as a tree (written through an
// index of its own, in the store; the blobs are the base's own, fetched from the remote ref, or
// the ones `storedIds` wrote into the run's own object folder, copied into the store then; a run
// the scan refuses leaves no object in the store),
// committed with the merge base as its parent by a FIXED identity (dvitest <dvitest@localhost>),
// its message naming the base. A tree equal to the merge base's is sent as the merge base itself.
// The user's index, refs, objects and work tree are not touched.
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
import { closeSync, constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, openSync, readlinkSync, readSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { KnownCacheError, knownFile, knownSet, type KnownBuild } from './known.js'
import { SENT_FILE } from './script.js'
import { fetchRemote, filterAttrs, isAncestor, keepObjects, objectFormat, openStore, ownEnv, ownGit, ownGitBytes, partialClone, runObjects, storedIds, userGit } from './store.js'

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
  /** The sha of the default branch's remote ref, or null when there is none. */
  remote: string | null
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
  /** The history store (store.ts) that holds the snapshot: the history is pushed from it. */
  store: string | null
  /** How the known set was had, when a match had to be checked against it. */
  known: KnownBuild | null
  /** Why the known set could not be used (every match then counts as new), or null. */
  knownError: string | null
  /** The checkout is a partial clone (what says so): the run stays here. Null: it is not. */
  partial: string | null
  /** Why the merge base is not an ancestor of the remote sha in the store, by real parents (the
   *  history the target would get is not the remote's): the run stays here. Null: it is. */
  ancestry: string | null
  /** WHAT WAS SENT, as the target must have it: the raw blob id and mode of every staged copy (the
   *  target's tree check, script.ts). Empty when nothing was staged. */
  sent: readonly SentEntry[]
}

/** The one list, staged: `files` are the ones copied into `dir`. */
export interface Staged extends SendList {
  dir: string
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

/** THE WILDCARD NAME RULES a doc file (`docName`, `isText`) does not meet: a doc ABOUT secrets or
 *  tokens is common, and gets the pattern scan instead. Every other rule meets it as any file. */
const DOC_NAME_RULES: ReadonlySet<string> = new Set(['credentials*', '*secret*', '*token*'])

/** A doc name: ONE extension, a doc one (any case). `credentials.json.md` is not one. */
const DOC_FILE = /^[^.]+\.(md|mdx|rst|adoc)$/i

/** The other name rules, in any case: a doc name one of them meets (`ID_RSA-token.MD`) keeps the
 *  wildcard rules. The rules themselves still match as they are written. */
const OTHER_NAMES_ANY_CASE: readonly RegExp[] = DENY_NAMES.filter(([label]) => !DOC_NAME_RULES.has(label)).map(([, re]) => new RegExp(re.source, re.flags.includes('i') ? re.flags : `${re.flags}i`))

/** May the wildcard rules pass the file named `name` (its bytes decide too: `isText`)? */
const docName = (name: string): boolean => DOC_FILE.test(name) && !OTHER_NAMES_ANY_CASE.some((re) => re.test(name))

/** A source name: its LAST extension a source one (any case; `secret-store.test.ts` is one), no data
 *  or config extension before it (`secrets.json.ts` is not one). */
const SOURCE_FILE = /^[^.]+(\.[^.]+)*\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs|rb|java|kt|swift|c|h|cc|cpp|cs|php)$/i
const DATA_INSIDE = /\.(json|jsonc|json5|ya?ml|toml|ini|conf|cfg|env|txt|tfvars|tf|properties|xml|csv|plist)\./i

/** May the wildcard rules pass a file named `name` that the merge base holds as a regular file (its
 *  bytes decide too: `isText`)? */
const sourceName = (name: string): boolean => SOURCE_FILE.test(name) && !DATA_INSIDE.test(name) && !OTHER_NAMES_ANY_CASE.some((re) => re.test(name))

/** A source file's text: a source name (`sourceName`, wherever the file is) whose bytes are text. In it a secret is a string,
 *  so an `assigned secret` match whose value is code is not one (`codeValue`). */
const sourceText = (name: string, bytes: Buffer): boolean => sourceName(name) && isText(bytes)

/** AN ENV TEMPLATE: a file of settings with made-up values, meant to be copied. On the merge base, its name is not a finding;
 *  a new line with a long value is (`templateValue`). */
const ENV_TEMPLATE = /^\.env\.(example|sample|template|dist)$/i

/** A line of an env template that sets a value of 16 or more characters (the quotes of a value quoted whole, or the trailing
 *  comment of an unquoted one, left out), or that is no setting and no comment and has 16 or more characters. */
function templateValue(line: string): boolean {
  const t = line.trim()
  if (t === '' || t.startsWith('#')) return false
  const m = /^(?:export\s+)?[A-Za-z_][A-Za-z0-9_.-]*\s*[=:]\s*(.*)$/.exec(t)
  // not a setting (a line of a value over many lines, for one): its length counts
  if (m === null) return t.replace(/\s/g, '').length >= 16
  let v = m[1]!.trim()
  if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v.endsWith(v[0])) v = v.slice(1, -1)
  else v = v.replace(/\s+#.*$/, '')
  return v.length >= 16
}

const UTF8 = new TextDecoder('utf-8', { fatal: true })

/** Text, as a doc is: no NUL byte (so no UTF-16), and valid UTF-8. */
function isText(buf: Buffer): boolean {
  if (buf.includes(0)) return false
  try {
    UTF8.decode(buf)
    return true
  } catch {
    return false
  }
}

/** Content that is a credential by its shape. */
export const SECRET_PATTERNS: readonly [string, RegExp][] = [
  // the whole block, so that the matched string is the key and not only its first line
  ['private key block', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----|$)/],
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

const git = userGit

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
  return { top, files, nested: nested.sort(), base, since, remote }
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
      // a private folder, whatever the umask (the file keeps its own mode inside it)
      mkdirSync(dirname(to), { recursive: true, mode: 0o700 })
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

const EVERY: readonly [string, RegExp][] = SECRET_PATTERNS.map(([n, re]) => [n, new RegExp(re.source, `${re.flags.replace('g', '')}g`)])

/** TWO PATTERNS ARE SLOW over a long history (every position is a start they try): their matches
 *  are found from a literal every match holds (`anchor`), walking back to where the match can start
 *  (over `back` characters, then to the first `first` one), and running the pattern only there.
 *  The matches are the same as `matchAll`'s (the cell in remote-known compares them), at a
 *  fraction of the time. */
const ANCHORED: Record<string, { anchor: RegExp; back: RegExp; first: RegExp | null }> = {
  'credential in a URL': { anchor: /:\/\//g, back: /[a-z0-9+.-]/i, first: /[a-z]/i },
  'assigned secret': { anchor: /SECRET|TOKEN|PASSW(?:OR)?D|API_?KEY|ACCESS_?KEY/gi, back: /[A-Za-z0-9_]/, first: null },
}

/** A text that holds none of a pattern's literals cannot match it: the pattern is not run. Each
 *  literal list names text every match of that pattern holds (the cell in remote-known checks a
 *  match of every pattern against `matchAll`). */
const REQUIRED: Record<string, readonly string[]> = {
  'private key block': ['PRIVATE KEY'],
  'GitHub token': ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_'],
  'GitLab token': ['glpat-'],
  'AWS access key id': ['AKIA', 'ASIA'],
  'Slack token': ['xox'],
  'Slack webhook': ['hooks.slack.com/services/'],
  'Google API key': ['AIza'],
  'Stripe key': ['k_live_'],
  'npm token': ['npm_'],
  'API key (sk-)': ['sk-'],
  'JSON web token': ['eyJ'],
}

/** Every literal of `REQUIRED`, found in ONE pass over a text (a lookahead, so that no literal
 *  hides another that overlaps it). */
const LITERALS = new RegExp(`(?=(${[...new Set(Object.values(REQUIRED).flat())].map((l) => l.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&')).join('|')}))`, 'g')

/** The literals of `REQUIRED` that `text` holds. */
export function literalsIn(text: string): Set<string> {
  const out = new Set<string>()
  for (const m of text.matchAll(LITERALS)) out.add(m[1]!)
  return out
}

/** Every match of the rule `name` (pattern `re`) in `text`, as `matchAll` finds them. `seen`: the
 *  literals the text holds (`literalsIn`), when the caller has them. */
export function allMatches(name: string, re: RegExp, text: string, seen: Set<string> = literalsIn(text)): string[] {
  return matchSpans(name, re, text, seen).map((m) => m.text)
}

/** `allMatches` with where each match ends in `text`. */
function matchSpans(name: string, re: RegExp, text: string, seen: Set<string>): { text: string; end: number }[] {
  const need = REQUIRED[name]
  if (need !== undefined && !need.some((l) => seen.has(l))) return []
  const a = ANCHORED[name]
  if (a === undefined) return [...text.matchAll(new RegExp(re.source, `${re.flags.replace('g', '')}g`))].map((m) => ({ text: m[0], end: m.index + m[0].length }))
  const sticky = new RegExp(re.source, `${re.flags.replace(/[gy]/g, '')}y`)
  const anchor = new RegExp(a.anchor.source, a.anchor.flags)
  const out: { text: string; end: number }[] = []
  let from = 0
  for (let m = anchor.exec(text); m !== null; m = anchor.exec(text)) {
    let s = m.index
    while (s > from && a.back.test(text[s - 1]!)) s--
    if (a.first !== null) {
      while (s < m.index && !a.first.test(text[s]!)) s++
      if (s === m.index) continue
    }
    sticky.lastIndex = s
    const hit = sticky.exec(text)
    if (hit !== null && hit[0].length > 0) {
      out.push({ text: hit[0], end: sticky.lastIndex })
      from = sticky.lastIndex
      anchor.lastIndex = from
    }
  }
  return out
}

/** The sha256 of a matched string: what the known set holds, never the string. */
const hashOf = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')

/** THE VALUE OF AN `assigned secret` MATCH, and whether it was quoted. */
const ASSIGNED_VALUE = /^([A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY)[A-Za-z0-9_]*)["']?\s*[:=]\s*(['"]?)([A-Za-z0-9/+_.=-]{16,})$/i
/** Names joined by dots (`said.value.replace`), or one name. */
const NAMES = /^[A-Za-z_]\w{0,31}(?:\.[A-Za-z_]\w{0,31})*$/
/** A part that reads as random, not as a name: 13 or more characters with upper case, lower case and a digit. */
const RANDOM = (part: string): boolean => part.length >= 13 && /[A-Z]/.test(part) && /[a-z]/.test(part) && /[0-9]/.test(part)

/** Whether an `assigned secret` match in a source file's text is code. ALL must hold: its key is a code name (it has a lower
 *  case letter: `token`, `apiToken`, not `API_TOKEN`); the text before it on its line has no comment mark and no quote at all
 *  (so it is not env text in a comment or a string on that line, whatever quote came first); its value is not quoted; it is names joined by dots (two or more)
 *  or a name the text goes on from with `(` (a call); no part reads as random (`RANDOM`) or starts like a JWT (`eyJ`).
 *  `before`: the text of the match's line before it; `next`: the character after it. */
function codeValue(match: string, before: string, next: string | undefined): boolean {
  const m = ASSIGNED_VALUE.exec(match)
  if (m === null || m[2] !== '' || !/[a-z]/.test(m[1]!)) return false
  if (/\/\/|\/\*|#|^\s*\*|['"`]/.test(before)) return false
  const value = m[3]!
  if (!NAMES.test(value)) return false
  const parts = value.split('.')
  if (parts.some((p) => RANDOM(p) || p.startsWith('eyJ'))) return false
  return parts.length >= 2 || next === '('
}

/** EVERY match of every pattern in every text of `buf`, as hashes, by rule (in pattern order). `code`: the bytes are a source
 *  file's text (`sourceText`), so an `assigned secret` match whose value is code (`codeValue`) is left out. It only leaves
 *  matches out, so what it gives is a subset of what it gives with no `code`: the known set, built with none, covers it. */
export function matchesOf(buf: Buffer, code = false): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  for (const text of textsOf(buf)) {
    const seen = literalsIn(text)
    for (const [name, re] of EVERY) {
      for (const m of matchSpans(name, re, text, seen)) {
        if (code && name === 'assigned secret') {
          const start = m.end - m.text.length
          if (codeValue(m.text, text.slice(text.lastIndexOf('\n', start - 1) + 1, start), text[m.end])) continue
        }
        let set = out.get(name)
        if (set === undefined) out.set(name, (set = new Set()))
        set.add(hashOf(m.text))
      }
    }
  }
  return out
}

function* hashesOf(buf: Buffer): Generator<string> {
  for (const set of matchesOf(buf).values()) yield* set
}

/** THE SEND CHECK'S MATCHER, for a check of your own: the hashes of every string in `bytes` that
 *  looks like a credential, every pattern and every reading (latin1, UTF-16), exactly as the send
 *  check finds them. Sorted, each once. Hashes only, never a value. EACH IS the lowercase hex sha256
 *  of the UTF-8 encoding of the matched string AS DECODED (latin1 or UTF-16), not of the raw bytes:
 *  compare it only with another `secretMatchHashes` result (the send check compares the same). */
export function secretMatchHashes(bytes: Buffer, path?: string): string[] {
  const code = typeof path === 'string' && sourceText(basename(path), bytes)
  return [...new Set([...matchesOf(bytes, code).values()].flatMap((set) => [...set]))].sort()
}

/** One staged copy as git keeps it: its mode, and the id of its blob. */
interface Entry {
  rel: string
  mode: '100644' | '100755' | '120000'
  sha: string
}

/** One sent file: its path, mode and the blob id of its RAW bytes (a link: of its text). */
export type SentEntry = Readonly<Entry>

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

/** What the staged copies are as git blobs of their raw bytes, read from `root` (no filter). */
function rawEntriesOf(list: Pick<SendList, 'top' | 'files'>, root: string): Entry[] {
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

/** The blobs of the tree of commit `base` in the store, by path, and the paths it holds as a
 *  regular file (mode 100644 or 100755: not a link). */
function treeOf(store: string, base: string): { at: Map<string, string>; regular: Set<string> } {
  const at = new Map<string, string>()
  const regular = new Set<string>()
  for (const e of z(ownGit(store, ['ls-tree', '-r', '-z', '--full-tree', base]))) {
    const tab = e.indexOf('\t')
    const [mode, type, sha] = e.slice(0, tab).split(' ')
    if (type !== 'blob') continue
    const rel = e.slice(tab + 1)
    at.set(rel, sha!)
    if (mode === '100644' || mode === '100755') regular.add(rel)
  }
  return { at, regular }
}

/** The real Git LFS pointer (spec v1) of a blob: its oid and size. */
const LFS_POINTER = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:([0-9a-f]{64})\nsize (0|[1-9][0-9]{0,18})\n$/
/** Any LFS pointer, extension lines too (the spec: the version line first, under 1024 bytes). It marks a path the
 *  remote holds only as a pointer; only the strict form above, verified, is exempt from the scan. */
const LFS_ANY_POINTER = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\n/

/** The sha256 of the file at `path`, read a piece at a time. */
function fileSha256(path: string): string {
  const h = createHash('sha256')
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(1024 * 1024)
    for (let n = readSync(fd, buf, 0, buf.length, null); n > 0; n = readSync(fd, buf, 0, buf.length, null)) h.update(buf.subarray(0, n))
  } finally {
    closeSync(fd)
  }
  return h.digest('hex')
}

/** THE ONE NAMED EXEMPTION: the files of `cands` whose base blob (in `at`) is a real LFS pointer
 *  to their raw bytes (the oid is the sha256 of the bytes, the size is theirs). `pointers`: every
 *  file of `cands` whose base blob is an LFS pointer of any form, extension lines too, verified or not. */
function verifiedLfs(store: string, root: string, cands: readonly Entry[], at: Map<string, string>): { out: Set<string>; pointers: Set<string> } {
  const out = new Set<string>()
  const pointers = new Set<string>()
  const files = cands.filter((e) => e.mode !== '120000' && at.has(e.rel))
  if (files.length === 0) return { out, pointers }
  const ids = [...new Set(files.map((e) => at.get(e.rel)!))]
  const small = new Set<string>()
  for (const line of ownGit(store, ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], { input: `${ids.join('\n')}\n` }).split('\n')) {
    const [id, type, size] = line.split(' ')
    if (type === 'blob' && Number(size) < 1024) small.add(id!)
  }
  if (small.size === 0) return { out, pointers }
  const want = [...small]
  const bytes = ownGitBytes(store, ['cat-file', '--batch'], `${want.join('\n')}\n`)
  const pointer = new Map<string, { oid: string; size: number }>()
  const anyPointer = new Set<string>()
  let off = 0
  for (const id of want) {
    const nl = bytes.indexOf(0x0a, off)
    const size = Number(bytes.subarray(off, nl).toString('latin1').split(' ')[2])
    const text = bytes.subarray(nl + 1, nl + 1 + size).toString('latin1')
    if (LFS_ANY_POINTER.test(text)) anyPointer.add(id)
    const m = LFS_POINTER.exec(text)
    if (m !== null) pointer.set(id, { oid: m[1]!, size: Number(m[2]) })
    off = nl + 1 + size + 1
  }
  for (const e of files) {
    const blob = at.get(e.rel)!
    if (anyPointer.has(blob)) pointers.add(e.rel)
    const p = pointer.get(blob)
    if (p === undefined) continue
    const path = join(root, e.rel)
    try {
      const st = lstatSync(path)
      if (st.isFile() && st.size === p.size && fileSha256(path) === p.oid) out.add(e.rel)
    } catch {
      /* gone: not exempt */
    }
  }
  return { out, pointers }
}

/** The staged copies as the snapshot will hold them, and the ones to scan. WHAT IS SCANNED is
 *  decided from the RAW bytes: a copy whose raw blob differs from the base's (and is not a verified
 *  LFS pointer's object). THE SNAPSHOT's blob of a scanned copy is the way git would store it
 *  (filters, eol rules), written into the run's own `objects` folder (never the store);
 *  `filtered`: the copies whose stored blob is not their raw bytes (their stored form is scanned
 *  too). A copy not scanned is the base's blob. */
function staged(list: Pick<SendList, 'top' | 'files' | 'base'>, root: string, store: string, objects: string): { raw: Entry[]; entries: Entry[]; scan: string[]; filtered: Map<string, string>; onBase: Map<string, string> } {
  const raw = rawEntriesOf(list, root)
  const { at, regular } = list.base === null ? { at: new Map<string, string>(), regular: new Set<string>() } : treeOf(store, list.base)
  const differ = raw.filter((e) => at.get(e.rel) !== e.sha)
  const { out: lfs, pointers } = verifiedLfs(store, root, differ, at)
  const scanned = differ.filter((e) => !lfs.has(e.rel))
  const stored = storedIds(
    list.top,
    root,
    objects,
    scanned.filter((e) => e.mode !== '120000').map((e) => e.rel),
  )
  // a link's blob is its text, with no filter
  for (const e of scanned.filter((x) => x.mode === '120000')) {
    const id = execFileSync('git', ['--git-dir', store, 'hash-object', '-w', '--no-filters', '--stdin'], { env: ownEnv({ GIT_OBJECT_DIRECTORY: objects }), input: Buffer.from(readlinkSync(join(root, e.rel), 'buffer')), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim()
    if (id !== e.sha) throw new Error(`the blob of ${e.rel} changed while it was written`)
  }
  const filtered = new Map<string, string>()
  const entries = raw.map((e) => {
    if (lfs.has(e.rel)) return { ...e, sha: at.get(e.rel)! }
    const id = stored.get(e.rel)
    if (id === undefined || id === e.sha) return e
    filtered.set(e.rel, id)
    return { ...e, sha: id }
  })
  // the paths the base holds as a regular file that is not an LFS pointer (their NAME is the remote's already), each with its base blob
  const onBase = new Map(scanned.filter((e) => regular.has(e.rel) && !pointers.has(e.rel)).map((e) => [e.rel, at.get(e.rel)!] as const))
  return { raw, entries, scan: scanned.map((e) => e.rel), filtered, onBase }
}

/** A file's rule: by name, unreadable or too big (never compared with the known set), or the
 *  matches of its content (and of its stored blob, when a filter changed it). */
type Scanned = { rel: string; rule: string } | { rel: string; matches: Map<string, Set<string>> }

function scanOne(rel: string, root: string, store: string, objects: string, storedId: string | undefined, baseId: string | undefined): Scanned {
  const name = basename(rel)
  const passable = docName(name) || (baseId !== undefined && sourceName(name))
  const template = baseId !== undefined && ENV_TEMPLATE.test(name)
  const byName = DENY_NAMES.find(([label, re]) => re.test(name) && !(passable && DOC_NAME_RULES.has(label)) && !(template && label === '.env.*'))
  if (byName !== undefined) return { rel, rule: `name: ${byName[0]}` }
  // the wildcard rule a passable name meets: it still applies to a link, and to bytes that are not text
  const wildcard = passable ? DENY_NAMES.find(([label, re]) => DOC_NAME_RULES.has(label) && re.test(name))?.[0] : undefined
  const path = join(root, rel)
  try {
    const st = lstatSync(path)
    if (wildcard !== undefined && !st.isFile()) return { rel, rule: `name: ${wildcard}` }
    if (template && !st.isFile()) return { rel, rule: 'name: .env.*' }
    if (st.isSymbolicLink()) return { rel, matches: matchesOf(Buffer.from(readlinkSync(path, 'buffer'))) }
    if (!st.isFile()) return { rel, matches: new Map() }
    if (st.size > SCAN_MAX_BYTES) return { rel, rule: `content: too big to scan (over ${SCAN_MAX_BYTES / 1024 / 1024} MB)` }
    const bytes = readAll(path, st.size)
    if (wildcard !== undefined && !isText(bytes)) return { rel, rule: `name: ${wildcard}` }
    if (template) {
      if (!isText(bytes)) return { rel, rule: 'name: .env.*' }
      const base = execFileSync('git', ['--git-dir', store, 'cat-file', 'blob', baseId!], { env: ownEnv({}), maxBuffer: SCAN_MAX_BYTES + 1024, stdio: ['ignore', 'pipe', 'ignore'] })
      const had = new Set(base.toString('utf8').split(/\r\n|\r|\n/))
      if (bytes.toString('utf8').split(/\r\n|\r|\n/).some((l) => !had.has(l) && templateValue(l))) return { rel, rule: 'content: template value' }
    }
    const code = sourceText(name, bytes)
    const matches = matchesOf(bytes, code)
    if (storedId !== undefined) {
      // the blob that is sent as history is the stored form: it is read too
      // it is in the run's own folder, or the store's (the base's own)
      const env = { GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: join(store, 'objects') }
      const size = Number(ownGit(store, ['cat-file', '-s', storedId], { env }).trim())
      if (size > SCAN_MAX_BYTES) return { rel, rule: `content: too big to scan (over ${SCAN_MAX_BYTES / 1024 / 1024} MB)` }
      const blob = execFileSync('git', ['--git-dir', store, 'cat-file', 'blob', storedId], { env: ownEnv(env), maxBuffer: SCAN_MAX_BYTES + 1024, stdio: ['ignore', 'pipe', 'ignore'] })
      for (const [rule, set] of matchesOf(blob, code && isText(blob))) {
        const into = matches.get(rule)
        if (into === undefined) matches.set(rule, set)
        else for (const h of set) into.add(h)
      }
    }
    return { rel, matches }
  } catch {
    return { rel, rule: 'content: could not be read' }
  }
}

/** What a scan found, and what the known set was. */
interface ScanResult {
  findings: Finding[]
  known: KnownBuild | null
  knownError: string | null
}

/** The findings of the files `scan`, read from `root` (the staged copy): a name rule, an unreadable
 *  or too big file, and a matched string that is NOT KNOWN on the remote ref (`remote`; none: every
 *  match is new). The known set is read only when there is a match to check. */
function scanFiles(scan: readonly string[], root: string, store: string, objects: string, filtered: Map<string, string>, onBase: ReadonlyMap<string, string>, remote: string | null, cache: string): ScanResult {
  const scanned = scan.map((rel) => scanOne(rel, root, store, objects, filtered.get(rel), onBase.get(rel)))
  let known: Set<string> | null = null
  let stats: KnownBuild | null = null
  let knownError: string | null = null
  if (remote !== null && scanned.some((s) => 'matches' in s && s.matches.size > 0)) {
    try {
      const k = knownSet(store, remote, knownFile(cache, store), SCAN_MAX_BYTES, hashesOf)
      known = k.hashes
      stats = k.stats
    } catch (e) {
      if (!(e instanceof KnownCacheError)) throw e
      knownError = e.message
    }
  }
  const findings: Finding[] = []
  for (const s of scanned) {
    if ('rule' in s) {
      findings.push({ file: s.rel, rule: s.rule })
      continue
    }
    for (const [rule, set] of s.matches) {
      if (known !== null && [...set].every((h) => known.has(h))) continue
      findings.push({ file: s.rel, rule: `content: ${rule}` })
      break
    }
  }
  return { findings, known: stats, knownError }
}

/** A path whose `filter` attribute names a filter other than `lfs`: the finding names the path
 *  and the attribute. */
function filterFindings(top: string, root: string, files: readonly string[]): Finding[] {
  return [...filterAttrs(top, root, files)].filter(([, v]) => v !== 'lfs').map(([file, v]) => ({ file, rule: `attribute: filter=${v}` }))
}

/** The findings of the staged copies in `root`: a filter attribute, and the content that is not
 *  on the remote branch. */
export function scanSend(list: Pick<SendList, 'top' | 'files' | 'base' | 'remote'>, root: string, cache: string): Finding[] {
  const store = openStore(cache, list.top)
  if (list.remote !== null) fetchRemote(store, list.top, list.remote)
  const objects = runObjects()
  try {
    const { scan, filtered, onBase } = staged(list, root, store, objects)
    return [...filterFindings(list.top, root, list.files), ...scanFiles(scan, root, store, objects, filtered, onBase, list.remote, cache).findings]
  } finally {
    rmSync(objects, { recursive: true, force: true })
  }
}

export const SNAPSHOT_NAME = 'dvitest'
export const SNAPSHOT_EMAIL = 'dvitest@localhost'

/** THE SNAPSHOT, IN THE STORE: the staged copies as one commit on top of the merge base (none: no
 *  parent). Every blob is in the store already (the run's own, copied after the scan passed, or the
 *  base's own). The tree
 *  is written through an index of its own, in the store. Throws when git cannot make it. */
export function snapshotOf(list: Pick<SendList, 'base'>, store: string, entries: readonly Entry[]): string {
  const tmp = mkdtempSync(join(store, 'dvitest-index-'))
  try {
    const env = { GIT_INDEX_FILE: join(tmp, 'index') }
    ownGit(store, ['update-index', '--add', '-z', '--index-info'], { env, input: entries.map((e) => `${e.mode} ${e.sha}\t${e.rel}\0`).join('') })
    const tree = ownGit(store, ['write-tree'], { env }).trim()
    if (list.base !== null && ownGit(store, ['rev-parse', `${list.base}^{tree}`]).trim() === tree) return list.base
    const who = { GIT_AUTHOR_NAME: SNAPSHOT_NAME, GIT_AUTHOR_EMAIL: SNAPSHOT_EMAIL, GIT_COMMITTER_NAME: SNAPSHOT_NAME, GIT_COMMITTER_EMAIL: SNAPSHOT_EMAIL }
    const message = `dvitest snapshot: the scanned tree this run sent\n\nbase: ${list.base ?? 'none (no remote branch in common)'}\n`
    return ownGit(store, ['commit-tree', '--no-gpg-sign', tree, ...(list.base === null ? [] : ['-p', list.base]), '-m', message], { env: who }).trim()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

/** The staged list `s` scanned, and, when clean, its snapshot in the store (under `cache`). The
 *  remote ref's history is brought into the store first; THE GUARD BEHIND THE HISTORY CHECK: a merge
 *  base that is not an ancestor of the remote sha in the store (by real parents) stops here, with
 *  nothing scanned. Throws only when git cannot make the snapshot. */
export function scanStaged(s: Staged, cache: string, o: { refused?: boolean } = {}): SendSet {
  const none = { scan: [], findings: [], snapshot: null, known: null, knownError: null, partial: null, ancestry: null, sent: [] }
  const store = openStore(cache, s.top)
  if (s.remote !== null) fetchRemote(store, s.top, s.remote)
  if (s.base !== null && s.remote !== null && !isAncestor(store, s.base, s.remote)) {
    return { ...s, ...none, store, ancestry: 'the merge base here is not an ancestor of the remote branch by its real parents, so the history the target would get is not the remote one' }
  }
  // THE RUN'S OWN OBJECTS: written here, copied into the store only when the scan passed
  const objects = runObjects()
  try {
    const { raw, entries, scan, filtered, onBase } = staged(s, s.dir, store, objects)
    const { findings, known, knownError } = scanFiles(scan, s.dir, store, objects, filtered, onBase, s.remote, cache)
    let snapshot: string | null = null
    // `refused`: the caller refuses the run already; nothing of it goes into the store
    if (findings.length === 0 && o.refused !== true) {
      keepObjects(objects, store)
      snapshot = snapshotOf(s, store, entries)
    }
    return { ...s, scan, findings, snapshot, store, known, knownError, partial: null, ancestry: null, sent: raw }
  } finally {
    rmSync(objects, { recursive: true, force: true })
  }
}

/** The one list of `top`, staged into `dir`, scanned there, and, when clean, its snapshot in the
 *  store (under `cache`); a filter attribute is a finding. With a nested repository nothing is
 *  staged or scanned. A remote run decides these through the supported shape (shape.ts) and
 *  `scanStaged`; this is the same check as one call. Throws only when git cannot list the tree or
 *  make the snapshot. */
export function prepareSend(top: string, remote: string | null, dir: string, cache: string): SendSet {
  const list = listSend(top, remote)
  const none = { scan: [], findings: [], snapshot: null, store: null, known: null, knownError: null, partial: null, ancestry: null, sent: [] }
  if (list.nested.length > 0) return { ...list, dir, ...none }
  const partial = partialClone(top)
  if (partial !== null) return { ...list, dir, ...none, partial }
  const s: Staged = { ...list, files: stageSend(list, dir), dir }
  const marked = filterFindings(top, dir, s.files)
  const set = scanStaged(s, cache, { refused: marked.length > 0 })
  return { ...set, findings: [...marked, ...set.findings] }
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

/** THE BYTES THAT GO TO A TARGET BESIDES THE FILES (its whole script, the list of the sent paths, the
 *  target's own settings a transport passes on), through the same content scan as the files: null
 *  when none of `whole` looks like a credential. On a match, the first of `parts` that matches by
 *  itself names it (the install command, a CLI word, ...); a match no single part holds is named as
 *  the target script. Names and rules, never a value. */
export function scanOutbound(whole: readonly string[], parts: readonly (readonly [string, string])[]): { part: string; rule: string } | null {
  let rule: string | null = null
  for (const text of whole) if ((rule = contentRule(text)) !== null) break
  if (rule === null) return null
  const bare = (r: string) => r.replace(/^content: /, '')
  for (const [part, text] of parts) {
    const own = contentRule(text)
    if (own !== null) return { part, rule: bare(own) }
  }
  return { part: 'target script', rule: bare(rule) }
}

/** THE LIST OF WHAT WAS SENT, written into the staged folder `dir` for the target's tree check
 *  (script.ts), and THE TIME OF EVERY STAGED FILE set FROM ITS CONTENT: rsync (rtest's sync) skips
 *  a file whose size and time match its copy in the mirror, so a changed file of the same size with
 *  the time it had (a time copied from here, which an edit can keep) would keep the mirror's old
 *  copy. A time made from the blob id is the same for the same content (an unchanged file is still
 *  skipped) and another for other content. Returns the list's path in `dir`. */
export function writeSent(dir: string, sent: readonly SentEntry[]): string {
  for (const e of sent) {
    if (e.mode === '120000') continue
    const t = 1_000_000_000 + Number.parseInt(e.sha.slice(0, 7), 16)
    utimesSync(join(dir, e.rel), t, t)
  }
  const format = sent[0]?.sha.length === 64 ? 'sha256' : 'sha1'
  mkdirSync(join(dir, dirname(SENT_FILE)), { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, SENT_FILE), JSON.stringify({ format, files: sent.map((e) => [e.rel, e.mode, e.sha]) }), { mode: 0o600 })
  return SENT_FILE
}
