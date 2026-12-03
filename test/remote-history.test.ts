// Pins THE SEND CHECK and THE SNAPSHOT at function level (review round 2), in temp git repos:
// - SEND EXACTLY WHAT IS SCANNED, HISTORY INCLUDED: what a target gets of the history is the
//   snapshot commit made from the scanned stage, with the merge base as its parent. A `.env` with
//   a token committed and then removed (H1), or deleted in the tree only (H2), neither pushed, is
//   reachable from nothing that is sent. CONTROL: with the remote ref at HEAD, the same commits are
//   shared already, and are reachable (they go as history).
// - The snapshot has a FIXED identity (dvitest <dvitest@localhost>), names the base sha in its
//   message, and leaves the user's index, refs and status as they were. A clean tree that is on
//   the remote branch already is sent as that commit, with no snapshot.
// - With NO remote ref (H3), every listed file is scanned, committed ones too: a committed `.env`
//   is found; CONTROL: the same tree with no secret goes; the snapshot has no parent.
// - THE SCAN LIST IS DECIDED FROM THE STAGED COPY: a tracked, unchanged file that gets a token
//   between the list and the copy is found. CONTROL: with no write, nothing is found.
// - JSON keys in quotes (`"password": "..."`) are an assigned secret; CONTROLS: the YAML form is
//   found, a long plain value under a plain key and an empty `passwordHint` are not.
// - A UTF-16 file (with or without a BOM, either byte order) is scanned as text. CONTROLS: UTF-8
//   is found; a binary file with NUL bytes and no token is not.
// - rtest splits RTEST_SSH on what Go counts as a space, U+0085 included: a target ssh word with
//   one is refused at config check, and the message says why. CONTROL: plain words pass.
import { execFileSync } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { checkRemoteOptions } from '../src/remote/config.js'
import { listSend, prepareSend, scanSend, stageSend } from '../src/remote/sendcheck.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'

afterAll(cleanupFixtures)

const git = (dir: string, ...a: string[]): string =>
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const id = () => Math.random().toString(16).slice(2, 10)
// shaped like real tokens, made at run time so no token-shaped string is in this file
const GH = () => ['gh', 'p_', `Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1Qq0${id().slice(0, 6)}`].join('')
const PW = () => `Zq8xV2mN4pL7wR9t${id()}`

function repo(): string {
  const dir = tempDir()
  git(dir, 'init', '-q')
  git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/main')
  writeFileSync(join(dir, 'a.txt'), 'hello\n')
  git(dir, 'add', '.')
  git(dir, 'commit', '-q', '-m', 'first')
  return dir
}
const head = (dir: string) => git(dir, 'rev-parse', 'HEAD')

/** Every object reachable from `refs` in the repository `gitDir`, as text: what a push of them can
 *  send (the snapshot lives in the history store, `set.store`). */
function reachable(gitDir: string, ...refs: string[]): string {
  const shas = git(gitDir, '--git-dir', gitDir, 'rev-list', '--objects', ...refs)
    .split('\n')
    .map((l) => l.split(' ')[0])
    .filter(Boolean)
  return execFileSync('git', ['--git-dir', gitDir, 'cat-file', '--batch'], { cwd: gitDir, input: `${shas.join('\n')}\n`, encoding: 'latin1', maxBuffer: 64 * 1024 * 1024 })
}

const check = (dir: string, remote: string | null) => prepareSend(dir, remote, tempDir(), tempDir())

describe('P1-A: the history a target gets holds nothing that was not scanned', () => {
  it('H1: a .env committed, then removed and committed, neither pushed: no object that is sent holds it', () => {
    const tok = GH()
    const dir = repo()
    const remote = head(dir)
    writeFileSync(join(dir, '.env'), `X=${tok}\n`)
    git(dir, 'add', '.env')
    git(dir, 'commit', '-q', '-m', 'oops')
    git(dir, 'rm', '-q', '.env')
    git(dir, 'commit', '-q', '-m', 'remove it')
    const set = check(dir, remote)
    expect(set.findings).toEqual([])
    expect(set.snapshot, 'a commit to send').toMatch(/^[0-9a-f]{40,64}$/)
    expect(reachable(set.store!, set.snapshot!, remote)).not.toContain(tok)
    // CONTROL: the search sees the token where it is (HEAD's history)
    expect(reachable(join(dir, '.git'), head(dir))).toContain(tok)
  })

  it('H2: a .env committed, not pushed, and deleted in the tree only: no object that is sent holds it', () => {
    const tok = GH()
    const dir = repo()
    const remote = head(dir)
    writeFileSync(join(dir, '.env'), `X=${tok}\n`)
    git(dir, 'add', '.env')
    git(dir, 'commit', '-q', '-m', 'oops')
    rmSync(join(dir, '.env'))
    const set = check(dir, remote)
    expect(set.findings).toEqual([])
    expect(reachable(set.store!, set.snapshot!, remote)).not.toContain(tok)
  })

  it('CONTROL: the same commits with the remote ref at HEAD are shared already, and go as history', () => {
    const tok = GH()
    const dir = repo()
    writeFileSync(join(dir, '.env'), `X=${tok}\n`)
    git(dir, 'add', '.env')
    git(dir, 'commit', '-q', '-m', 'public')
    git(dir, 'rm', '-q', '.env')
    git(dir, 'commit', '-q', '-m', 'removed')
    const set = check(dir, head(dir))
    expect(set.findings).toEqual([])
    expect(reachable(set.store!, set.snapshot!)).toContain(tok)
  })

  it('the snapshot: a fixed identity, the base sha in its message, the merge base as its parent; the index, refs and status are as they were', () => {
    const dir = repo()
    const remote = head(dir)
    git(dir, '-c', 'user.email=unpushed@example.com', 'commit', '-q', '--allow-empty', '-m', 'unpushed message')
    writeFileSync(join(dir, 'new.txt'), 'new\n')
    writeFileSync(join(dir, 'a.txt'), 'changed\n')
    const before = { status: git(dir, 'status', '--porcelain'), refs: git(dir, 'for-each-ref'), index: readFileSync(join(dir, '.git', 'index')) }
    const set = check(dir, remote)
    expect(set.findings).toEqual([])
    const c = git(dir, '--git-dir', set.store!, 'cat-file', 'commit', set.snapshot!)
    expect(c).toMatch(/^author dvitest <dvitest@localhost> /m)
    expect(c).toMatch(/^committer dvitest <dvitest@localhost> /m)
    expect(c).toContain(remote)
    expect(c).toMatch(/snapshot/)
    expect(c).not.toContain('unpushed')
    expect(git(dir, '--git-dir', set.store!, 'rev-list', '--parents', '-n', '1', set.snapshot!).split(' ').slice(1)).toEqual([remote])
    expect(git(dir, '--git-dir', set.store!, 'ls-tree', '-r', '--name-only', set.snapshot!).split('\n').sort()).toEqual(['a.txt', 'new.txt'])
    expect(git(dir, '--git-dir', set.store!, 'show', `${set.snapshot!}:a.txt`)).toBe('changed')
    expect({ status: git(dir, 'status', '--porcelain'), refs: git(dir, 'for-each-ref'), index: readFileSync(join(dir, '.git', 'index')) }).toEqual(before)
  })

  it('a clean tree on the remote branch is sent as that commit: no snapshot is made', () => {
    const dir = repo()
    const set = check(dir, head(dir))
    expect(set.snapshot).toBe(head(dir))
  })
})

describe('P1-B: with no remote ref, every listed file is scanned', () => {
  it('H3: a committed .env with a token and no remote ref is found, by name', () => {
    const tok = GH()
    const dir = repo()
    writeFileSync(join(dir, '.env'), `X=${tok}\n`)
    git(dir, 'add', '.env')
    git(dir, 'commit', '-q', '-m', 'committed')
    const set = check(dir, null)
    expect(set.findings).toEqual([{ file: '.env', rule: 'name: .env' }])
    expect(JSON.stringify(set)).not.toContain(tok)
  })

  it('a committed file whose content is a token, no remote ref: found by its content', () => {
    const tok = GH()
    const dir = repo()
    writeFileSync(join(dir, 'notes.md'), `${tok}\n`)
    git(dir, 'add', '.')
    git(dir, 'commit', '-q', '-m', 'committed')
    expect(check(dir, null).findings).toEqual([{ file: 'notes.md', rule: 'content: GitHub token' }])
  })

  it('CONTROL: the same tree with no secret is not found, and its snapshot has no parent', () => {
    const dir = repo()
    writeFileSync(join(dir, 'notes.md'), 'plain notes\n')
    git(dir, 'add', '.')
    git(dir, 'commit', '-q', '-m', 'committed')
    const set = check(dir, null)
    expect(set.findings).toEqual([])
    expect(git(dir, '--git-dir', set.store!, 'rev-list', '--parents', '-n', '1', set.snapshot!).split(' ')).toHaveLength(1)
  })
})

describe('P3-1: what is scanned is decided from the staged copy', () => {
  it('a tracked, unchanged file that gets a token between the list and the copy is found', () => {
    const tok = GH()
    const dir = repo()
    writeFileSync(join(dir, 'clean.txt'), 'ok\n')
    git(dir, 'add', '.')
    git(dir, 'commit', '-q', '-m', 'clean')
    const list = listSend(dir, head(dir))
    writeFileSync(join(dir, 'clean.txt'), `X=${tok}\n`)
    const stage = tempDir()
    stageSend(list, stage)
    expect(readFileSync(join(stage, 'clean.txt'), 'utf8')).toContain(tok)
    expect(scanSend(list, stage, tempDir())).toEqual([{ file: 'clean.txt', rule: 'content: GitHub token' }])
  })

  it('CONTROL: with no write between, nothing is found', () => {
    const dir = repo()
    writeFileSync(join(dir, 'clean.txt'), 'ok\n')
    git(dir, 'add', '.')
    git(dir, 'commit', '-q', '-m', 'clean')
    const list = listSend(dir, head(dir))
    const stage = tempDir()
    stageSend(list, stage)
    expect(scanSend(list, stage, tempDir())).toEqual([])
  })
})

describe('P2: a JSON key in quotes is an assigned secret', () => {
  const found = (name: string, text: string) => {
    const dir = repo()
    writeFileSync(join(dir, name), text)
    return check(dir, head(dir)).findings
  }
  it('{ "password": "..." } is found', () => {
    expect(found('config.json', `{ "password": "${PW()}" }\n`)).toEqual([{ file: 'config.json', rule: 'content: assigned secret' }])
  })
  it('{"apiKey":"..."} is found', () => {
    expect(found('settings.json', `{"apiKey":"${PW()}"}\n`)).toEqual([{ file: 'settings.json', rule: 'content: assigned secret' }])
  })
  it("{'db_password': '...'} is found", () => {
    expect(found('conf.py', `{'db_password': '${PW()}'}\n`)).toEqual([{ file: 'conf.py', rule: 'content: assigned secret' }])
  })
  it('CONTROL: the YAML form is still found', () => {
    expect(found('app.yml', `db:\n  password: ${PW()}\n`)).toEqual([{ file: 'app.yml', rule: 'content: assigned secret' }])
  })
  it('CONTROL: a long plain value under a plain key, and an empty passwordHint, are not found', () => {
    expect(found('plain.json', `{"name": "a-long-plain-value-of-many-letters", "passwordHint": ""}\n`)).toEqual([])
  })
})

describe('P3-2: a UTF-16 file is scanned as text', () => {
  const found = (name: string, buf: Buffer) => {
    const dir = repo()
    writeFileSync(join(dir, name), buf)
    return check(dir, head(dir)).findings
  }
  const be = (s: string) => Buffer.from(s, 'utf16le').swap16()
  it('UTF-16LE with a BOM', () => {
    expect(found('u.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`X=${GH()}\n`, 'utf16le')]))).toEqual([{ file: 'u.txt', rule: 'content: GitHub token' }])
  })
  it('UTF-16LE with no BOM', () => {
    expect(found('u.txt', Buffer.from(`X=${GH()}\n`, 'utf16le'))).toEqual([{ file: 'u.txt', rule: 'content: GitHub token' }])
  })
  it('UTF-16BE with a BOM', () => {
    expect(found('u.txt', Buffer.concat([Buffer.from([0xfe, 0xff]), be(`X=${GH()}\n`)]))).toEqual([{ file: 'u.txt', rule: 'content: GitHub token' }])
  })
  it('CONTROL: UTF-8 is found', () => {
    expect(found('u.txt', Buffer.from(`X=${GH()}\n`))).toEqual([{ file: 'u.txt', rule: 'content: GitHub token' }])
  })
  it('CONTROL: a binary file with NUL bytes and no token is not found', () => {
    const bin = Buffer.alloc(4096)
    for (let i = 0; i < bin.length; i++) bin[i] = (i * 37) % 256
    expect(found('blob.bin', bin)).toEqual([])
  })
})

describe('P3-3: an rtest ssh word that rtest would split is refused at config check', () => {
  const rt = (ssh: string[]) => ({ targets: [{ name: 'box', transport: 'rtest' as const, host: 'h', ssh }] })
  it('a word holding U+0085 (a space to Go) is refused, and the message says why', () => {
    expect(() => checkRemoteOptions(rt(['ssh', '-o', 'ProxyCommand=a\u0085b']))).toThrow(/split on spaces/)
  })
  it('a word holding a plain space is refused', () => {
    expect(() => checkRemoteOptions(rt(['ssh', '-i', '/a b/key']))).toThrow(/space/)
  })
  it('CONTROL: plain words pass', () => {
    expect(() => checkRemoteOptions(rt(['ssh', '-p', '2222', '-o', 'StrictHostKeyChecking=no']))).not.toThrow()
  })
})
