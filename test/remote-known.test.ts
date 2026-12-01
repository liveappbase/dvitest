// Pins THE KNOWN-STRING RULE and HOW GIT WOULD STORE A FILE (review round 3), at function level, in
// temp git repos:
// - A CHANGED FILE IS SCANNED WHOLE, BUT ONLY A MATCHED STRING THAT IS NEW RELATIVE TO THE REMOTE
//   REF REFUSES. "Known" = the exact matched string occurs in some blob reachable from the remote
//   ref (any path, any commit), found by the same patterns in the same decodings (latin1, UTF-16).
//   Cells: an edited fixture file whose fake token is unchanged goes; a NEW test file with a token
//   copied from another fixture goes; a token only in an older commit of the remote ref is known;
//   a UTF-16 file with a known token goes. CONTROLS: a new token added AFTER the known one in the
//   edited file stays here (every match is checked, not the first); a new file with a new token
//   stays here; a UTF-16 file with a new token stays here.
// - THE KNOWN SET'S CACHE: sha256 hashes of matched strings only, never a value; in dvitest's cache
//   folder; mode 0600; keyed on the remote sha; built INCREMENTALLY: after one new commit on the
//   remote ref, the second build reads only that commit's new blobs (counted); the same remote sha
//   again reads none; a remote ref that is not a descendant (a force push) is built in full. A cache
//   that cannot be read (a folder in its place), or is open to others (mode 0644), refuses, with a
//   line. CONTROL: the same run with a sound cache goes.
// - NO REMOTE REF: every match refuses (nothing to compare with), and the reason says so.
// - A FILE WITH A CLEAN FILTER OR AN EOL ATTRIBUTE: its SNAPSHOT blob is the way git would store
//   it; what is SCANNED is decided from its raw bytes (round 4: remote-raw). With `*.txt text
//   eol=crlf` and a clean tree, the CRLF files are scanned, nothing is found, and the snapshot IS
//   the merge base. A file behind a verified REAL LFS pointer whose working copy is over the scan
//   limit is not "too big to scan" while it is unchanged. CONTROLS: a real edit to the eol file is
//   the one file in the snapshot's diff, stored as LF; a real edit to the big file is too big. The
//   STORED form is scanned too: a clean filter that writes a token into the blob is found; CONTROL:
//   the same filter writing a plain value is not.
// - THE FAST MATCHER of the two slow patterns (a URL with a password, an assigned secret) finds the
//   same matches as `matchAll`, on edge strings and on a generated text of many shapes. CONTROL: the
//   generated text holds matches of both (the comparison is not of two empty lists). And EVERY
//   pattern, with the literal a text must hold before it is run, finds a sample match of its own.
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { allMatches, prepareSend, SCAN_MAX_BYTES, SECRET_PATTERNS } from '../src/remote/sendcheck.js'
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
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const id = () => Math.random().toString(16).slice(2, 10)
// shaped like real tokens, made at run time so no token-shaped string is in this file
const GH = () => ['gh', 'p_', `Fx9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1Qq0${id().slice(0, 6)}`].join('')

interface Known {
  build: 'cached' | 'incremental' | 'full'
  blobs: number
}
type Set = ReturnType<typeof prepareSend> & { known?: Known | null; knownError?: string | null; store?: string | null }

function repo(files: Record<string, string | Buffer> = {}): string {
  const dir = tempDir()
  git(dir, 'init', '-q')
  git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/main')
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
const check = (dir: string, remote: string | null, cache = tempDir()): Set => prepareSend(dir, remote, tempDir(), cache) as Set
const FIX = 'test/fixtures/auth.test.ts'
const fixture = (tok: string) => `export const fake = { token: '${tok}' }\n`

describe('round 3, P2-a: only a matched string NEW relative to the remote ref refuses', () => {
  it('an edited fixture file whose fake token is unchanged goes', () => {
    const tok = GH()
    const dir = repo({ [FIX]: fixture(tok) })
    writeFileSync(join(dir, FIX), `${fixture(tok)}export const more = 1\n`)
    const set = check(dir, head(dir))
    expect(set.scan).toContain(FIX)
    expect(set.findings).toEqual([])
    expect(set.snapshot).toMatch(/^[0-9a-f]{40,64}$/)
  })

  it('CONTROL: a NEW token added after the known one in the edited file stays here (every match is checked)', () => {
    const tok = GH()
    const dir = repo({ [FIX]: fixture(tok) })
    writeFileSync(join(dir, FIX), `${fixture(tok)}export const other = '${GH()}'\n`)
    const set = check(dir, head(dir))
    expect(set.findings).toEqual([{ file: FIX, rule: 'content: GitHub token' }])
    expect(set.snapshot).toBeNull()
  })

  it('a NEW test file with a token copied from another fixture goes', () => {
    const tok = GH()
    const dir = repo({ [FIX]: fixture(tok) })
    writeFileSync(join(dir, 'test/other.test.ts'), `const t = "${tok}"\n`)
    expect(check(dir, head(dir)).findings).toEqual([])
  })

  it('CONTROL: a new file with a new token stays here', () => {
    const dir = repo({ [FIX]: fixture(GH()) })
    writeFileSync(join(dir, 'test/other.test.ts'), `const t = "${GH()}"\n`)
    expect(check(dir, head(dir)).findings).toEqual([{ file: 'test/other.test.ts', rule: 'content: GitHub token' }])
  })

  it('a token only in an OLDER commit of the remote ref (deleted since) is known', () => {
    const tok = GH()
    const dir = repo({ [FIX]: fixture(tok) })
    rmSync(join(dir, FIX))
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'gone')
    writeFileSync(join(dir, 'new.test.ts'), fixture(tok))
    expect(check(dir, head(dir)).findings).toEqual([])
  })

  it('a UTF-16 file with a known token goes; CONTROL: one with a new token stays here', () => {
    const tok = GH()
    const dir = repo({ [FIX]: fixture(tok) })
    writeFileSync(join(dir, 'u16.txt'), Buffer.from(`X=${tok}\n`, 'utf16le'))
    expect(check(dir, head(dir)).findings).toEqual([])
    writeFileSync(join(dir, 'u16.txt'), Buffer.from(`X=${GH()}\n`, 'utf16le'))
    expect(check(dir, head(dir)).findings).toEqual([{ file: 'u16.txt', rule: 'content: GitHub token' }])
  })

  it('NO REMOTE REF: a committed fixture token refuses, and the reason says there is nothing to compare with', () => {
    const dir = repo({ [FIX]: fixture(GH()) })
    const set = check(dir, null)
    expect(set.since).toBe('no-remote')
    expect(set.findings).toEqual([{ file: FIX, rule: 'content: GitHub token' }])
    expect(set.snapshot).toBeNull()
  })
})

describe('round 3, P2-a: the known set is cached as hashes, 0600, keyed on the remote sha, built incrementally', () => {
  const cacheFiles = (cache: string): string[] => {
    const out: string[] = []
    const walk = (d: string) => {
      for (const n of readdirSync(d)) {
        const p = join(d, n)
        if (statSync(p).isDirectory()) {
          if (!n.endsWith('.git')) walk(p)
        } else out.push(p)
      }
    }
    walk(cache)
    return out
  }
  const knownFile = (cache: string): string => {
    const f = cacheFiles(cache).filter((p) => p.includes(`${join('known', '')}`))
    expect(f, cacheFiles(cache).join('\n')).toHaveLength(1)
    return f[0]!
  }

  it('hashes only, mode 0600, keyed on the remote sha; a second build after ONE new commit reads only its new blobs; the same sha reads none', () => {
    const tok = GH()
    const dir = repo({ [FIX]: fixture(tok) })
    const cache = tempDir()
    writeFileSync(join(dir, 'test/copy.test.ts'), fixture(tok))
    const first = check(dir, head(dir), cache)
    expect(first.findings).toEqual([])
    expect(first.known?.build).toBe('full')
    const f = knownFile(cache)
    expect(statSync(f).mode & 0o777).toBe(0o600)
    const text = readFileSync(f, 'utf8')
    expect(text).toContain(head(dir))
    expect(text).not.toContain(tok)
    expect(text).not.toContain(tok.slice(0, 12))
    // one new commit on the remote ref: three new blobs (two new files and a changed one)
    writeFileSync(join(dir, 'n1.txt'), 'one\n')
    writeFileSync(join(dir, 'n2.txt'), 'two\n')
    writeFileSync(join(dir, 'a.txt'), 'hello again\n')
    git(dir, 'add', '.')
    git(dir, 'reset', '-q', 'test/copy.test.ts')
    git(dir, 'commit', '-q', '-m', 'second')
    const second = check(dir, head(dir), cache)
    expect(second.findings).toEqual([])
    expect(second.known).toEqual({ build: 'incremental', blobs: 3 })
    expect(readFileSync(knownFile(cache), 'utf8')).toContain(head(dir))
    const third = check(dir, head(dir), cache)
    expect(third.known).toEqual({ build: 'cached', blobs: 0 })
    // a remote ref that is not a descendant of the cached one (a force push): built in full
    git(dir, 'reset', '-q', '--soft', 'HEAD~1')
    git(dir, 'commit', '-q', '-m', 'second, rewritten')
    expect(check(dir, head(dir), cache).known?.build).toBe('full')
  })

  it('a cache that cannot be read (a folder in its place) refuses, with a line; CONTROL: a sound cache goes', () => {
    const tok = GH()
    const dir = repo({ [FIX]: fixture(tok) })
    writeFileSync(join(dir, 'test/copy.test.ts'), fixture(tok))
    const cache = tempDir()
    expect(check(dir, head(dir), cache).findings).toEqual([])
    const f = knownFile(cache)
    rmSync(f)
    mkdirSync(f)
    const bad = check(dir, head(dir), cache)
    expect(bad.findings).toEqual([{ file: 'test/copy.test.ts', rule: 'content: GitHub token' }])
    expect(bad.knownError).toMatch(/could not be read/)
    expect(bad.knownError).not.toContain(tok)
    expect(bad.snapshot).toBeNull()
  })

  it('a cache open to others (mode 0644) refuses, with a line', () => {
    const tok = GH()
    const dir = repo({ [FIX]: fixture(tok) })
    writeFileSync(join(dir, 'test/copy.test.ts'), fixture(tok))
    const cache = tempDir()
    check(dir, head(dir), cache)
    chmodSync(knownFile(cache), 0o644)
    const bad = check(dir, head(dir), cache)
    expect(bad.findings).toHaveLength(1)
    expect(bad.knownError).toMatch(/open to others/)
  })
})

describe('round 3, P2-b: a file is compared the way git would store it', () => {
  it('*.txt text eol=crlf, a clean tree, HEAD = remote: the CRLF files are scanned (raw bytes), nothing is found, and the snapshot IS the base', () => {
    const dir = repo({ '.gitattributes': '*.txt text eol=crlf\n', 'b.txt': 'one\ntwo\n' })
    // the work tree as git checks it out: CRLF
    rmSync(join(dir, 'b.txt'))
    rmSync(join(dir, 'a.txt'))
    git(dir, 'checkout', '--', 'a.txt', 'b.txt')
    expect(readFileSync(join(dir, 'b.txt'), 'latin1')).toBe('one\r\ntwo\r\n')
    expect(git(dir, 'status', '--porcelain')).toBe('')
    const set = check(dir, head(dir))
    // the raw bytes differ, so both are scanned (round 4); the stored form is the base's
    expect(set.scan).toEqual(['a.txt', 'b.txt'])
    expect(set.findings).toEqual([])
    expect(set.snapshot).toBe(head(dir))
  })

  it('CONTROL: a real edit to the CRLF file is scanned, and is the one file in the snapshot diff', () => {
    const dir = repo({ '.gitattributes': '*.txt text eol=crlf\n', 'b.txt': 'one\ntwo\n' })
    rmSync(join(dir, 'b.txt'))
    rmSync(join(dir, 'a.txt'))
    git(dir, 'checkout', '--', 'a.txt', 'b.txt')
    writeFileSync(join(dir, 'b.txt'), 'one\r\ntwo\r\nthree\r\n')
    const set = check(dir, head(dir))
    expect(set.scan).toContain('b.txt')
    const store = set.store ?? join(dir, '.git')
    expect(execFileSync('git', ['--git-dir', store, 'diff', '--name-only', head(dir), set.snapshot!], { encoding: 'utf8' }).trim()).toBe('b.txt')
    // stored as git stores it: LF
    expect(execFileSync('git', ['--git-dir', store, 'cat-file', 'blob', `${set.snapshot!}:b.txt`], { encoding: 'latin1' })).toBe('one\ntwo\nthree\n')
  })

  // a clean filter that writes a REAL Git LFS pointer (spec v1): the blob is the pointer, the
  // working copy is big
  const pointerRepo = (): string => {
    const dir = repo({ '.gitattributes': '*.bin filter=lfs diff=lfs merge=lfs -text\n' })
    git(dir, 'config', 'filter.lfs.clean', `node ${JSON.stringify(join(REPO, 'test', 'support', 'lfs-clean.mjs'))}`)
    git(dir, 'config', 'filter.lfs.smudge', 'cat')
    const big = Buffer.alloc(SCAN_MAX_BYTES + 1024, 7)
    writeFileSync(join(dir, 'big.bin'), big)
    git(dir, 'add', '.')
    git(dir, 'commit', '-q', '-m', 'big')
    return dir
  }

  it('an unchanged file behind a verified LFS pointer, over the scan limit, is not scanned and not "too big"', () => {
    const dir = pointerRepo()
    const set = check(dir, head(dir))
    expect(set.scan).toEqual([])
    expect(set.findings).toEqual([])
    expect(set.snapshot).toBe(head(dir))
  })

  it('CONTROL: a real edit to the big file is scanned, and is too big', () => {
    const dir = pointerRepo()
    writeFileSync(join(dir, 'big.bin'), Buffer.alloc(SCAN_MAX_BYTES + 2048, 8))
    const set = check(dir, head(dir))
    expect(set.findings).toEqual([{ file: 'big.bin', rule: `content: too big to scan (over ${SCAN_MAX_BYTES / 1024 / 1024} MB)` }])
  })

  it('the STORED form is scanned too: a clean filter that writes a token into the blob is found; CONTROL: a plain value is not', () => {
    const tok = GH()
    // the one filter name that does not keep a run here by itself (round 4)
    const dir = repo({ '.gitattributes': '*.cfg filter=lfs\n' })
    git(dir, 'config', 'filter.lfs.clean', `sed s/PLACEHOLDER/${tok}/`)
    writeFileSync(join(dir, 'app.cfg'), 'key=PLACEHOLDER\n')
    expect(check(dir, head(dir)).findings).toEqual([{ file: 'app.cfg', rule: 'content: GitHub token' }])
    git(dir, 'config', 'filter.lfs.clean', 'sed s/PLACEHOLDER/plain/')
    expect(check(dir, head(dir)).findings).toEqual([])
  })
})

describe('round 3: the fast matcher finds what matchAll finds', () => {
  const EDGE = [
    'xhttps://user:secretpw@host',
    'x_https://user:secretpw@host a1b-c://u:pppppp@h',
    'Foo.Bar+baz-1://aa:bbbbbb@cc',
    '9abc://u:pppppp@h',
    'ab://u:pppppp@h:x://v:qqqqqq@k',
    'a.b-c+d://u:pppppppp@h ://u:pppppp@h',
    'MY_API_KEY=abcdefghijklmnopqr x_token_y: "abcdefghijklmnopqrstu" passwordHint= aaaaaaaaaaaaaaaaaaaaa',
    'tokentoken=abcdefghijklmnopqrstuvwxyz SECRETSECRET:aaaaaaaaaaaaaaaaaaaaaaaaa',
    // a key inside the value of an earlier match: one match, not two
    'token=aaaaaaaaaaaaaaaa.TOKEN=bbbbbbbbbbbbbbbbbbbb',
    "{'db_password': 'abcdefghijklmnopqrstuvwxyz'} {\"apiKey\":\"abcdefghijklmnopqrstuvwxyz\"}",
  ]
  // a seeded text of many shapes: near misses and hits of both patterns, glued with separators
  const generated = (): string => {
    let x = 7
    const rnd = (n: number) => ((x = (x * 1103515245 + 12345) % 2 ** 31), x % n)
    const pick = (a: readonly string[]) => a[rnd(a.length)]!
    const run = (n: number) => 'abcdefghijklmnopqrstuvwxyz0123456789'.slice(0, n)
    const out: string[] = []
    for (let i = 0; i < 12000; i++) {
      out.push(
        rnd(2) === 0
          ? `${pick(['', 'x', '9', '_', 'a.b', 'git+', '-'])}${pick(['https', 'ftp', ''])}${pick(['://', ':/', '//'])}${pick(['user', '', 'u@'])}${pick([':', ''])}${run(rnd(12))}${pick(['@', ''])}${pick(['host', 'h:1', ''])}`
          : `${pick(['', 'my_', 'x', 'MY_'])}${pick(['API_KEY', 'apikey', 'token', 'Secret', 'password', 'passwd', 'pass', 'access_key'])}${pick(['', '_x', 'Hint'])}${pick(['"', "'", ''])}${pick(['=', ': ', ' = ', ''])}${pick(['"', "'", ''])}${run(8 + rnd(24))}`,
        pick([' ', '\n', '/', '', ',', 'x']),
      )
    }
    return out.join('')
  }
  for (const name of ['credential in a URL', 'assigned secret']) {
    it(`${name}: the same matches as matchAll`, () => {
      const re = SECRET_PATTERNS.find(([n]) => n === name)![1]
      const all = (t: string) => [...t.matchAll(new RegExp(re.source, `${re.flags}g`))].map((m) => m[0])
      for (const t of [...EDGE, generated()]) expect(allMatches(name, re, t)).toEqual(all(t))
      // CONTROL: the generated text has matches to compare
      expect(all(generated()).length).toBeGreaterThan(10)
    })
  }
})

describe('round 3: a pattern is skipped only when its match cannot be there', () => {
  // one sample match per pattern, made at run time so no token-shaped string is in this file
  const r = (n: number) => 'Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0Uv1Wx2Yz3Ab4Cd5Ef6Gh7Ij8Kl9'.slice(0, n)
  const SAMPLES: Record<string, string> = {
    'private key block': ['-----BEGIN RSA PRIVATE', ' KEY-----\nabc\n-----END RSA PRIVATE KEY-----'].join(''),
    'GitHub token': `x ${['gh', 's_'].join('')}${r(36)} y`,
    'GitLab token': `${['gl', 'pat-'].join('')}${r(24)}`,
    'AWS access key id': `${['AS', 'IA'].join('')}ABCDEFGHIJKLMNOP`,
    'Slack token': `${['xo', 'xb-'].join('')}${r(20)}`,
    'Slack webhook': `https://hooks.slack.com/services/${r(30)}`,
    'Google API key': `${['AI', 'za'].join('')}${r(35)}`,
    'Stripe key': `${['rk', '_live_'].join('')}${r(24)}`,
    'npm token': `${['np', 'm_'].join('')}${r(36)}`,
    'API key (sk-)': `${['sk', '-proj-'].join('')}${r(40)}`,
    'JSON web token': `${['ey', 'J'].join('')}${r(12)}.${['ey', 'J'].join('')}${r(12)}.${r(12)}`,
    'credential in a URL': `postgres://admin:${r(10)}@db.example`,
    'assigned secret': `DB_PASSWORD=${r(20)}`,
  }
  it('every pattern has a sample, and each sample is found as matchAll finds it', () => {
    expect(Object.keys(SAMPLES).sort()).toEqual(SECRET_PATTERNS.map(([n]) => n).sort())
    for (const [name, re] of SECRET_PATTERNS) {
      const t = `before ${SAMPLES[name]} after`
      const all = [...t.matchAll(new RegExp(re.source, `${re.flags}g`))].map((m) => m[0])
      expect(all.length, name).toBeGreaterThan(0)
      expect(allMatches(name, re, t), name).toEqual(all)
    }
  })
})
