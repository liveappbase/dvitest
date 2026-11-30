// THE SEND CHECK, on the sending side, before any transport call.
//
// A target gets the tree as it is: the tracked files and the files git does not ignore. Tracked
// files are in the history that is pushed anyway; the risk is an UNTRACKED file that nobody meant
// to share: a `.env` someone forgot to ignore, notes with a token pasted in. A target's own copy
// cannot be the wall (a transport may keep a mirror of the tree after the run), so the wall is
// here: when an untracked, not ignored file has a credential-like NAME, or its CONTENT matches a
// secret pattern, the run does NOT go away. It runs here, and the line names the file and the
// rule, never the value.
//
// A LINK is checked by its own text (where it points), never by what it points to: the transport
// sends a link as a link. A file too big to scan is a finding too: what is not read is not known
// to be clean.
import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, lstatSync, openSync, readlinkSync, readSync } from 'node:fs'
import { basename, join } from 'node:path'

export interface Finding {
  /** The file, relative to the top of the tree. */
  file: string
  /** Which rule found it: `name: <pattern>` or `content: <pattern name>`. Never a value. */
  rule: string
}

export interface SendCheck {
  findings: Finding[]
  /** A `.rtestignore` at the top: the rtest transport sends less than git would. */
  rtestignore: boolean
  /** How many untracked, not ignored files the tree has. */
  untracked: number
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

function untrackedFiles(top: string): string[] {
  const out = execFileSync('git', ['-C', top, 'ls-files', '-z', '--others', '--exclude-standard'], {
    encoding: 'latin1',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  return out.split('\0').filter((p) => p !== '')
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

/** The findings of the tree at `top`. Throws only when git cannot list the tree. */
export function sendCheck(top: string): SendCheck {
  const files = untrackedFiles(top)
  const findings: Finding[] = []
  for (const rel of files) {
    const byName = DENY_NAMES.find(([, re]) => re.test(basename(rel)))
    if (byName !== undefined) {
      findings.push({ file: rel, rule: `name: ${byName[0]}` })
      continue
    }
    const path = join(top, rel)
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
  return { findings, rtestignore: existsSync(join(top, '.rtestignore')), untracked: files.length }
}
