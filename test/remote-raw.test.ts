// Pins WHAT IS SENT IS WHAT IS SCANNED (review round 4), at function level, in temp git repos:
// - THE SCAN SET IS DECIDED FROM THE RAW BYTES a transport sends: a file is scanned when the blob
//   id of its raw staged bytes differs from the base blob at its path. A clean filter that maps a
//   working copy onto the base blob (a git-crypt-like reversible filter: plain text checked out,
//   the committed blob its cipher; a redacting filter) does not hide a NEW token in that working
//   copy; nor does a name ending in a carriage return, which `hash-object --stdin-paths` reads as
//   the name without it. CONTROLS: a CRLF-only checkout of a file holding a KNOWN fixture token
//   goes (the known set clears it); a REAL Git LFS pointer (spec v1, the oid the sha256 of the raw
//   bytes) for an unchanged file over the scan limit is the one named exemption, and goes; a real
//   edit to that file is scanned again.
// - The snapshot blob of a name ending in a carriage return is its own bytes, not another file's.
// - A PATH WITH A `filter` ATTRIBUTE OTHER THAN `lfs` keeps the run here, whatever it holds (its
//   owner marked it special; a secret in a format no pattern knows would leave in clear). The
//   finding names the path and the attribute, never content. CONTROL: an lfs path goes.
// - THE STORE GETS NO OBJECT OF A REFUSED RUN: after a run refused by name or by content, no
//   object in the history store holds the refused file's canary. CONTROL: after a clean run the
//   snapshot's blobs are in the store and a push of the snapshot from it works.
// - A BLOBLESS PARTIAL CLONE keeps the run here, and says so (the known set needs every blob of
//   the remote ref's history). CONTROL: a full clone of the same history goes.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { prepareSend, SCAN_MAX_BYTES } from '../src/remote/sendcheck.js'
import { cleanupFixtures, REPO, tempDir } from './support/fixture.js'

// the cells' git, and the send check's, read no global or system config: a machine with git-lfs
// installed has a `filter.lfs.process` there, which would run in place of the cells' own filter
const saved = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM }
beforeAll(() => {
  const empty = join(tempDir(), 'gitconfig')
  writeFileSync(empty, '')
  Object.assign(process.env, { GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: '1' })
})
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  cleanupFixtures()
})

const git = (dir: string, ...a: string[]): string =>
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', '-c', 'protocol.file.allow=always', ...a], {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
const id = () => Math.random().toString(16).slice(2, 10)
// shaped like real tokens, made at run time so no token-shaped string is in this file
const GH = () => ['gh', 'p_', `Rr9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1Qq0${id().slice(0, 6)}`].join('')
const blob = (bytes: string | Buffer) => createHash('sha1').update(`blob ${Buffer.byteLength(bytes)}\0`).update(bytes).digest('hex')
const LFS_CLEAN = `node ${JSON.stringify(join(REPO, 'test', 'support', 'lfs-clean.mjs'))}`

type SendSet = ReturnType<typeof prepareSend> & { partial?: string | null }

function repo(files: Record<string, string | Buffer> = {}, setup?: (dir: string) => void): string {
  const dir = tempDir()
  git(dir, 'init', '-q')
  git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/main')
  setup?.(dir)
  writeFileSync(join(dir, 'a.txt'), 'hello\n')
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(join(dir, f, '..'), { recursive: true })
    writeFileSync(join(dir, f), c)
  }
  git(dir, 'add', '.')
  git(dir, 'commit', '-q', '-m', 'first')
  return dir
}
const head = (dir: string) => git(dir, 'rev-parse', 'HEAD')
const check = (dir: string, remote: string | null, cache = tempDir()): SendSet => prepareSend(dir, remote, tempDir(), cache) as SendSet

/** The blob id at `path` in commit `c` of the store (null: not there). */
function blobAt(store: string, c: string, path: string): string | null {
  const out = execFileSync('git', ['--git-dir', store, 'ls-tree', '-z', '--full-tree', c], { encoding: 'utf8' })
  for (const e of out.split('\0').filter(Boolean)) {
    const tab = e.indexOf('\t')
    if (e.slice(tab + 1) === path) return e.slice(0, tab).split(' ')[2]!
  }
  return null
}

/** Every object of the store (reachable or not, loose or packed), as text. */
const allObjects = (store: string) => execFileSync('git', ['--git-dir', store, 'cat-file', '--batch-all-objects', '--batch'], { encoding: 'latin1', maxBuffer: 256 * 1024 * 1024 })

describe('round 4, P1: the scan set is decided from the raw bytes that are sent', () => {
  it('a git-crypt-like filter: the plain-text checkout holds a NEW token, its clean form IS the base blob; the token is found and named', () => {
    const tok = GH()
    const dir = repo({ '.gitattributes': '*.cfg filter=crypt\n', 'app.cfg': `KEY=${tok}\n` }, (d) => {
      // a reversible clean filter (rot13): the committed blob is the cipher, the checkout plain text
      git(d, 'config', 'filter.crypt.clean', 'tr A-Za-z N-ZA-Mn-za-m')
      git(d, 'config', 'filter.crypt.smudge', 'tr A-Za-z N-ZA-Mn-za-m')
    })
    // its clean form IS the base blob
    expect(git(dir, 'hash-object', '--path=app.cfg', 'app.cfg')).toBe(git(dir, 'rev-parse', 'HEAD:app.cfg'))
    const set = check(dir, head(dir))
    expect(set.scan).toContain('app.cfg')
    expect(set.findings).toContainEqual({ file: 'app.cfg', rule: 'content: GitHub token' })
    expect(set.snapshot).toBeNull()
  })

  it('a redacting filter: the working copy holds a NEW token, its clean form IS the base blob; the token is found and named', () => {
    const dir = repo({ '.gitattributes': '*.cfg filter=redact\n', 'app.cfg': 'TOKEN=REDACTED\n' }, (d) => {
      git(d, 'config', 'filter.redact.clean', 'sed "s/^TOKEN=.*/TOKEN=REDACTED/"')
      git(d, 'config', 'filter.redact.smudge', 'cat')
    })
    const tok = GH()
    writeFileSync(join(dir, 'app.cfg'), `TOKEN=${tok}\n`)
    // its clean form IS the base blob
    expect(git(dir, 'hash-object', '--path=app.cfg', 'app.cfg')).toBe(git(dir, 'rev-parse', 'HEAD:app.cfg'))
    const set = check(dir, head(dir))
    expect(set.findings).toContainEqual({ file: 'app.cfg', rule: 'content: GitHub token' })
    expect(JSON.stringify(set.findings)).not.toContain(tok.slice(0, 10))
    expect(set.snapshot).toBeNull()
  })

  it('a name ending in a carriage return whose twin without it is unchanged: a NEW token in it is found and named', () => {
    const dir = repo({ x: 'plain\n', 'x\r': 'plain\n' })
    writeFileSync(join(dir, 'x\r'), `plain\nexport const t = '${GH()}'\n`)
    const set = check(dir, head(dir))
    expect(set.scan).toEqual(['x\r'])
    expect(set.findings).toContainEqual({ file: 'x\r', rule: 'content: GitHub token' })
  })

  it('the snapshot blob of a name ending in a carriage return is its own bytes', () => {
    const dir = repo({ x: 'plain\n', 'x\r': 'plain\n' })
    writeFileSync(join(dir, 'x\r'), 'other\n')
    const set = check(dir, head(dir))
    expect(set.findings).toEqual([])
    expect(blobAt(set.store!, set.snapshot!, 'x\r')).toBe(blob('other\n'))
    expect(blobAt(set.store!, set.snapshot!, 'x')).toBe(blob('plain\n'))
  })

  it('CONTROL: a CRLF-only checkout of a file holding a KNOWN fixture token goes; the snapshot IS the base', () => {
    const tok = GH()
    const dir = repo({ '.gitattributes': '*.ts text eol=crlf\n', 'test/auth.test.ts': `export const fake = '${tok}'\n` })
    // the work tree as git checks it out: CRLF
    rmSync(join(dir, 'test/auth.test.ts'))
    git(dir, 'checkout', '--', 'test/auth.test.ts')
    expect(readFileSync(join(dir, 'test/auth.test.ts'), 'latin1')).toBe(`export const fake = '${tok}'\r\n`)
    expect(git(dir, 'status', '--porcelain')).toBe('')
    const set = check(dir, head(dir))
    expect(set.scan).toContain('test/auth.test.ts')
    expect(set.findings).toEqual([])
    expect(set.snapshot).toBe(head(dir))
  })

  it('CONTROL: a new token in that CRLF checkout stays here', () => {
    const tok = GH()
    const dir = repo({ '.gitattributes': '*.ts text eol=crlf\n', 'test/auth.test.ts': `export const fake = '${tok}'\n` })
    writeFileSync(join(dir, 'test/auth.test.ts'), `export const fake = '${tok}'\r\nexport const b = '${GH()}'\r\n`)
    expect(check(dir, head(dir)).findings).toEqual([{ file: 'test/auth.test.ts', rule: 'content: GitHub token' }])
  })
})

describe('round 4, P1: a REAL LFS pointer is the one named exemption', () => {
  const lfsRepo = (): string =>
    repo({ '.gitattributes': '*.bin filter=lfs diff=lfs merge=lfs -text\n', 'big.bin': Buffer.alloc(SCAN_MAX_BYTES + 1024, 7) }, (d) => {
      git(d, 'config', 'filter.lfs.clean', LFS_CLEAN)
      git(d, 'config', 'filter.lfs.smudge', 'cat')
    })

  it('the committed blob is a real pointer (spec v1, oid = sha256 of the raw bytes, size)', () => {
    const dir = lfsRepo()
    const ptr = git(dir, 'cat-file', 'blob', 'HEAD:big.bin')
    const raw = readFileSync(join(dir, 'big.bin'))
    expect(`${ptr}\n`).toBe(`version https://git-lfs.github.com/spec/v1\noid sha256:${createHash('sha256').update(raw).digest('hex')}\nsize ${raw.length}\n`)
  })

  it('CONTROL: an unchanged file over the scan limit behind a verified pointer is not scanned and goes; the snapshot IS the base', () => {
    const dir = lfsRepo()
    const set = check(dir, head(dir))
    expect(set.scan).toEqual([])
    expect(set.findings).toEqual([])
    expect(set.snapshot).toBe(head(dir))
  })

  it('a real edit to it is scanned (the pointer no longer verifies), and is too big', () => {
    const dir = lfsRepo()
    writeFileSync(join(dir, 'big.bin'), Buffer.alloc(SCAN_MAX_BYTES + 2048, 8))
    const set = check(dir, head(dir))
    expect(set.findings).toEqual([{ file: 'big.bin', rule: `content: too big to scan (over ${SCAN_MAX_BYTES / 1024 / 1024} MB)` }])
  })

  it('a pointer-shaped base blob whose oid is NOT the raw bytes: scanned (a new token is found)', () => {
    const dir = repo({ 'p.txt': `version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\nsize 10\n` })
    writeFileSync(join(dir, 'p.txt'), `x = '${GH()}'\n`)
    expect(check(dir, head(dir)).findings).toEqual([{ file: 'p.txt', rule: 'content: GitHub token' }])
  })
})

describe("round 4: a path with a filter attribute other than lfs keeps the run here", () => {
  it('a git-crypt-like filter on a file holding a secret no pattern knows: one finding names the path and the attribute, never content', () => {
    const secret = `launch code ${id()}-alpha-zulu`
    const dir = repo({ '.gitattributes': 'vault/*.conf filter=crypt\n', 'vault/keys.conf': `${secret}\n` }, (d) => {
      git(d, 'config', 'filter.crypt.clean', 'tr A-Za-z N-ZA-Mn-za-m')
      git(d, 'config', 'filter.crypt.smudge', 'tr A-Za-z N-ZA-Mn-za-m')
    })
    const set = check(dir, head(dir))
    expect(set.findings).toEqual([{ file: 'vault/keys.conf', rule: 'attribute: filter=crypt' }])
    expect(JSON.stringify(set)).not.toContain(secret)
    expect(set.snapshot).toBeNull()
  })

  it('CONTROL: an lfs path with a verified pointer, and a path with the filter unset, go', () => {
    const dir = repo({ '.gitattributes': '*.bin filter=lfs -text\n*.conf -filter\n', 'big.bin': Buffer.alloc(4096, 3), 'plain.conf': 'x=1\n' }, (d) => {
      git(d, 'config', 'filter.lfs.clean', LFS_CLEAN)
      git(d, 'config', 'filter.lfs.smudge', 'cat')
    })
    const set = check(dir, head(dir))
    expect(set.findings).toEqual([])
    expect(set.snapshot).toBe(head(dir))
  })
})

describe('round 4, P2-1: the store gets no object of a refused run', () => {
  it('an untracked .env refused by its NAME: no object in the store holds its canary', () => {
    const canary = `c4env${id()}${id()}`
    const dir = repo()
    writeFileSync(join(dir, '.env'), `X=${canary}\n`)
    const set = check(dir, head(dir))
    expect(set.findings).toEqual([{ file: '.env', rule: 'name: .env' }])
    expect(set.store).not.toBeNull()
    expect(allObjects(set.store!)).not.toContain(canary)
  })

  it('notes refused by their CONTENT: no object in the store holds their canary', () => {
    const canary = `c4notes${id()}${id()}`
    const dir = repo()
    writeFileSync(join(dir, 'notes.md'), `${canary}\nx = '${GH()}'\n`)
    const set = check(dir, head(dir))
    expect(set.findings).toEqual([{ file: 'notes.md', rule: 'content: GitHub token' }])
    expect(allObjects(set.store!)).not.toContain(canary)
  })

  it("CONTROL: a clean run: the snapshot's blobs are in the store, and a push of the snapshot from it works", () => {
    const canary = `c4clean${id()}${id()}`
    const dir = repo()
    writeFileSync(join(dir, 'notes.md'), `${canary}\n`)
    writeFileSync(join(dir, 'a.txt'), 'changed\n')
    const set = check(dir, head(dir))
    expect(set.findings).toEqual([])
    expect(set.snapshot).not.toBe(head(dir))
    expect(allObjects(set.store!)).toContain(canary)
    expect(blobAt(set.store!, set.snapshot!, 'notes.md')).toBe(blob(`${canary}\n`))
    const target = tempDir()
    git(target, 'init', '-q', '--bare')
    execFileSync('git', ['--git-dir', set.store!, 'push', '-q', target, `${set.snapshot!}:refs/heads/run`], { stdio: 'ignore' })
    expect(git(target, '--git-dir', target, 'show', 'run:notes.md')).toBe(canary)
  })
})

describe('round 4, P2-3: a blobless partial clone', () => {
  const server = (): string => {
    const dir = repo({ 'b.txt': 'two\n' })
    writeFileSync(join(dir, 'a.txt'), 'hello again\n')
    git(dir, 'commit', '-q', '-am', 'second')
    git(dir, 'config', 'uploadpack.allowFilter', 'true')
    return dir
  }

  it('keeps the run here, and the reason names the partial clone', () => {
    const up = server()
    const dir = join(tempDir(), 'clone')
    git(up, 'clone', '-q', '--filter=blob:none', `file://${up}`, dir)
    writeFileSync(join(dir, 'a.txt'), 'changed here\n')
    const set = check(dir, git(dir, 'rev-parse', 'origin/main'))
    // what says so: the promisor remote the clone fetches missing blobs from
    expect(set.partial).toMatch(/promisor|partialclone/i)
    expect(set.snapshot).toBeNull()
  })

  it('CONTROL: a full clone of the same history goes', () => {
    const up = server()
    const dir = join(tempDir(), 'clone')
    git(up, 'clone', '-q', `file://${up}`, dir)
    writeFileSync(join(dir, 'a.txt'), 'changed here\n')
    const set = check(dir, git(dir, 'rev-parse', 'origin/main'))
    expect(set.partial ?? null).toBeNull()
    expect(set.findings).toEqual([])
    expect(set.snapshot).toMatch(/^[0-9a-f]{40}$/)
  })
})
