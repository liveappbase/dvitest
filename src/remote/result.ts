// What comes back from a target: its stdout carries ONE tar of the run's result folder, and nothing
// else (the target's own output goes to stderr). The folder holds `rc` (the exit code of vitest on
// the target), `top` (the target's root of the tree) and `blob/` (vitest's blob report).
//
// THE TAR IS READ HERE, not by a tar program: only plain files named `rc`, `top` and `blob/<name>`
// are taken, so what a target sends can never write outside the folder it is read into.
//
// A RESULT THAT IS NOT WHOLE IS NEVER GREEN: no report, a report that does not parse, a report of
// another vitest version, or no exit code each makes the result unusable, and the caller turns
// that into a RED run that names the target.
//
// THE PATHS. The report names the target's paths; each is rewritten to the local root, so the
// local reporters print the same paths as a local run. Both roots are written as JSON string
// content before they are replaced, so a path with a `"` or a backslash stays valid JSON.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type Result = { ok: true; blobDir: string; rc: number } | { ok: false; why: string }

const BLOB_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function octal(buf: Buffer, off: number, len: number): number {
  const s = buf.toString('latin1', off, off + len).replace(/\0.*$/s, '').trim()
  return s === '' ? 0 : Number.parseInt(s, 8)
}

function str(buf: Buffer, off: number, len: number): string {
  return buf.toString('utf8', off, off + len).replace(/\0.*$/s, '')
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

/** A string as the content of a JSON string (no quotes around it). */
const asJson = (s: string): string => JSON.stringify(s).slice(1, -1)

/** Read the result tar into `into`; the report goes to `into/blob`, paths rewritten. */
export function readResult(tar: Buffer, into: string, localVersion: string, localTop: string): Result {
  const files = untar(tar)
  const blobs = [...files].filter(([n]) => n.startsWith('blob/') && BLOB_NAME.test(n.slice(5)))
  if (blobs.length === 0) return { ok: false, why: 'no test report came back' }
  const rcText = files.get('rc')?.toString('utf8').trim()
  if (rcText === undefined || !/^\d+$/.test(rcText)) return { ok: false, why: 'no exit code came back' }
  const targetTop = files.get('top')?.toString('utf8').trim()
  if (targetTop === undefined || !targetTop.startsWith('/')) return { ok: false, why: 'the target did not say where its tree was' }
  const blobDir = join(into, 'blob')
  mkdirSync(blobDir, { recursive: true, mode: 0o700 })
  for (const [name, body] of blobs) {
    let text = body.toString('utf8')
    const version = blobVersion(text)
    if (version === null) return { ok: false, why: `the test report ${name.slice(5)} does not parse` }
    if (version !== localVersion) return { ok: false, why: `the test report is from vitest ${version}, and this vitest is ${localVersion}` }
    // the report is JSON: each root is matched and written as JSON string content (a `"` or a
    // backslash in a path is escaped there)
    if (targetTop !== localTop) text = text.split(asJson(targetTop)).join(asJson(localTop))
    writeFileSync(join(blobDir, name.slice(5)), text)
  }
  return { ok: true, blobDir, rc: Number(rcText) }
}
