// THE KNOWN STRINGS: what the secret patterns match in the blobs reachable from the remote ref.
// A changed file is scanned whole, and only a matched string that is NEW relative to the remote
// ref keeps a run here: a fake token in a test fixture that is on the remote branch already is
// shared already, also when it is copied into a new file or a changed one.
//
// The set holds sha256 HASHES of the matched strings, never a value. It is kept in dvitest's cache
// folder (a file only the user can read and write, mode 0600), keyed on the remote sha, and built
// INCREMENTALLY: only the blobs new since the cached sha are read (`rev-list --objects <new> --not
// <cached>`) when the cached sha is an ancestor of the new one; otherwise (a force push, a store
// that lost it) the set is built again in full, so a string the remote no longer has is not kept.
// A cache that cannot be read or written, or that others could change, is an ERROR: the caller
// treats every match as new (the safe side) and says why. A blob over the scan limit is not read:
// its strings are not known.
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { ownGit, ownGitBytes } from './store.js'

export interface KnownBuild {
  /** `cached`: the cache was for this sha; `incremental`: the blobs new since the cached sha were
   *  read; `full`: every blob reachable from the remote ref was read. */
  build: 'cached' | 'incremental' | 'full'
  /** How many blobs were read. */
  blobs: number
}

/** The cache cannot be used: the run treats every match as new. The message names no value. */
export class KnownCacheError extends Error {}

interface CacheFile {
  v: 1
  remote: string
  hashes: string[]
}

/** Where the known set of the store `store` is kept. */
export const knownFile = (cache: string, store: string): string => join(cache, 'known', `${basename(store).replace(/\.git$/, '')}.json`)

function readCache(file: string): CacheFile | null {
  let st
  try {
    st = lstatSync(file)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new KnownCacheError(`the known-string cache ${file} could not be read (${(e as NodeJS.ErrnoException).code ?? 'error'}); remove it`)
  }
  if (!st.isFile()) throw new KnownCacheError(`the known-string cache ${file} could not be read (not a file); remove it`)
  if ((st.mode & 0o077) !== 0) throw new KnownCacheError(`the known-string cache ${file} is open to others (mode ${(st.mode & 0o777).toString(8)}); remove it`)
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new KnownCacheError(`the known-string cache ${file} is not this user's; remove it`)
  let v: unknown
  try {
    v = JSON.parse(readFileSync(file, 'utf8'))
  } catch (e) {
    throw new KnownCacheError(`the known-string cache ${file} could not be read (${(e as NodeJS.ErrnoException).code ?? 'not a cache file'}); remove it`)
  }
  const c = v as CacheFile
  if (c === null || typeof c !== 'object' || c.v !== 1 || typeof c.remote !== 'string' || !Array.isArray(c.hashes) || !c.hashes.every((h) => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h))) {
    throw new KnownCacheError(`the known-string cache ${file} could not be read (not a cache file); remove it`)
  }
  return c
}

function writeCache(file: string, c: CacheFile): void {
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.tmp`
    writeFileSync(tmp, JSON.stringify(c), { mode: 0o600, flag: 'wx' })
    chmodSync(tmp, 0o600)
    renameSync(tmp, file)
  } catch (e) {
    throw new KnownCacheError(`the known-string cache ${file} could not be written (${(e as NodeJS.ErrnoException).code ?? 'error'})`)
  }
}

/** The blobs of `ids` (object ids, any type), up to `maxBytes` each, read a part at a time. */
function* blobsOf(store: string, ids: string, maxBytes: number): Generator<Buffer> {
  const check = ownGit(store, ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], { input: ids })
  const want: { id: string; size: number }[] = []
  for (const line of check.split('\n')) {
    const [id, type, size] = line.split(' ')
    if (type === 'blob' && Number(size) <= maxBytes) want.push({ id: id!, size: Number(size) })
  }
  const PART = 64 * 1024 * 1024
  for (let i = 0; i < want.length; ) {
    let bytes = 0
    const part: string[] = []
    while (i < want.length && (part.length === 0 || bytes + want[i]!.size <= PART)) {
      bytes += want[i]!.size
      part.push(want[i]!.id)
      i++
    }
    const out = ownGitBytes(store, ['cat-file', '--batch'], `${part.join('\n')}\n`)
    let at = 0
    for (let n = 0; n < part.length; n++) {
      const nl = out.indexOf(0x0a, at)
      const size = Number(out.subarray(at, nl).toString('latin1').split(' ')[2])
      yield out.subarray(nl + 1, nl + 1 + size)
      at = nl + 1 + size + 1
    }
  }
}

/** The known set for the remote sha `remote` (in the store): from the cache, extended with the
 *  blobs new since the cached sha, or built in full; the cache is written back. `hashesOf` gives
 *  the hashes of every matched string of a blob. Throws KnownCacheError. */
export function knownSet(store: string, remote: string, file: string, maxBytes: number, hashesOf: (buf: Buffer) => Iterable<string>): { hashes: Set<string>; stats: KnownBuild } {
  const cached = readCache(file)
  if (cached !== null && cached.remote === remote) return { hashes: new Set(cached.hashes), stats: { build: 'cached', blobs: 0 } }
  let from: CacheFile | null = null
  if (cached !== null) {
    try {
      ownGit(store, ['merge-base', '--is-ancestor', cached.remote, remote])
      from = cached
    } catch {
      from = null
    }
  }
  const ids = ownGit(store, ['rev-list', '--objects', '--no-object-names', remote, ...(from === null ? [] : ['--not', from.remote])])
  const hashes = new Set(from?.hashes ?? [])
  let blobs = 0
  for (const buf of blobsOf(store, ids, maxBytes)) {
    blobs++
    for (const h of hashesOf(buf)) hashes.add(h)
  }
  writeCache(file, { v: 1, remote, hashes: [...hashes].sort() })
  return { hashes, stats: { build: from === null ? 'full' : 'incremental', blobs } }
}
