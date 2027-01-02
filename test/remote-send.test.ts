// Pins WHAT A REMOTE RUN SENDS, and when it sends nothing, in real vitest runs of the basic fixture
// sent to the fake target (test/support/local-transport.mjs). The fake copies EXACTLY what it is
// given to send, as the real transports do, so a cell here sees what a target would get. Every
// cell checks what EXISTS in the target's run folder (kept with DVT_FAKE_KEEP=1), never what a
// list says. What the real transports add is in remote-e2e (the same classes, on real targets).
// - A NESTED git repository or a SUBMODULE that git does not ignore keeps the run here (one line
//   names its path; no transport call), with a `.env` the inner repo ignores and one it does not.
//   CONTROL: the same repository inside an ignored folder goes, and that folder is not sent; a
//   plain untracked file goes and arrives.
// - A file whose content is NOT on the remote branch is scanned: a STAGED, never-committed `.env`;
//   a MODIFIED tracked file with a token (also one marked skip-worktree); a modified tracked
//   `.npmrc` with an `_authToken`; a token COMMITTED but not pushed. Each keeps the run here, and the line names the file and the rule,
//   never the value. CONTROLS: a staged plain file, a modified file without the token, an
//   unchanged tracked `.npmrc`, and the token already on the remote branch each go, and arrive.
//   With NO remote branch every listed file is scanned, committed ones too (a committed `.env`
//   keeps the run here), and one line says so; CONTROL: the same tree with no secret goes.
// - An ignored file is never sent (also one with a backslash in its name); a tracked link to a
//   file outside the tree that holds a token keeps the run here, naming the link (round 9), and
//   nothing is sent.
// - THE POLICY PER TARGET: each target is asked before its first transport call; a refused target
//   is skipped and the next is asked; all refused: the run is refused, one row. CONTROL: t1
//   admits: one call.
// - A branch named with #, + or @ runs there on the same branch name.
// - An allowed variable whose VALUE looks like a credential keeps the run here; the line and the
//   local row name the variable and the rule, never the value. CONTROL: a plain value goes.
// - No temp folder and no staged tree is left on any path: a whole result, a red result, a throw,
//   Ctrl-C, and a lost connection (also when this process's event loop runs late, so the run on
//   the target ended before the fake transport's kill was due). CONTROL: while a run is away, both
//   exist.
// - A plugin after dvitest() that sets the include changes what a run with targets, on an auto
//   route that stays here, runs exactly as it does with no targets (narrowed and widened).
// - REVIEW ROUND 4: a redacting clean filter whose clean form of the working copy IS the base blob
//   does not hide a NEW token in that copy (the line names the file and the rule); a git-crypt-like
//   filter on a file holding a secret no pattern knows keeps the run here (the line names the path
//   and the attribute, never content); a blobless partial clone keeps the run here, and the line
//   names it. Nothing reaches the target in each. CONTROLS: an lfs file whose committed blob is a
//   verified pointer to its working bytes goes, and the bytes arrive; a full clone of the same
//   history goes.
// - DOC NAMES, at function level (prepareSend): a REGULAR doc file (.md .mdx .rst .adoc, any case)
//   does not meet the wildcard name rules (credentials*, *secret*, *token*) and gets the content
//   scan: clean docs pass; a new GitHub token in one is a finding; a doc whose first token is known
//   and whose second is new is a finding (CONTROL: the known one alone passes). CONTROLS that stay
//   findings by name: .env.md and .env.secret.md (.env.*), credentials.json, secrets.txt,
//   src/secrets.ts, src/token-census.ts, token.txt; a LINK named secrets.md (its regular twin
//   passes). D1: a doc name with a second extension (credentials.json.md, secrets.env.md,
//   id_token.json.mdx) and a doc whose bytes are not UTF-8 text (a NUL, a bad UTF-8 byte, UTF-16)
//   keep the name rule; CONTROL: clean secrets.md, credentials.md, token-rotation.md pass. D2: a doc
//   name another rule meets in any case (.ENV.secret.MD, ID_RSA-token.MD) keeps the wildcard rules.
//   One real remote run: a clean docs/secrets.md goes and arrives.
// - CODE VALUES AND ENV TEMPLATES: in a source file's text an assigned secret whose value is code (a call, a chain
//   of names) is no finding; CONTROLS: the same lines in a .sh, .txt, no-extension, .json and config.json.ts file, a
//   quoted value or chain, env text in a template literal, a string or a comment, a dotted token or passphrase in a
//   comment or docstring, an env-style key, a random-looking call, a JWT-like chain, a chain with other characters, a
//   string after a quote of another kind or an escaped quote or a quote in a regular expression, a /* comment, a doc
//   comment line and one name on a line of a template literal are findings; a source file with a NUL byte, in UTF-16 or as a link keeps the rule. secretMatchHashes(bytes, path): a source path (its file
//   name) drops a code value, and with a source path the hashes are a subset of those with none. An env template the
//   base holds passes with new comments and short values; a new line with a value of 16+ characters (any key, export,
//   a colon form, the 16-character edge, any case of the name, CR line ends, a value over many lines) is
//   `content: template value`; a long line the base copy has is not, and a trailing comment, a 14-character quoted
//   and a 15-character value pass. CONTROLS: a new template,
//   .env.local, .env.example.local, .env.local.example, .env.production, a NUL byte and a link keep `name: .env.*`.
// - THE MATCHER EXPORT: secretMatchHashes, from the package entry, gives the hashes the send check
//   finds (matchesOf), every pattern and the UTF-16 reading, and the sha256 of each made-up token;
//   sorted, not in pattern order, and a string found twice is there once. CONTROL: bytes with no
//   match give an empty list.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, symlinkSync, unlinkSync, writeFileSync, existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import * as entry from '../src/index.js'
import { matchesOf, prepareSend } from '../src/remote/sendcheck.js'
import { cleanupFixtures, freshQueueFixture, REPO, runFixture, tempDir } from './support/fixture.js'
import { holder, killChildren, waitFor } from './support/queue.js'
import { copyHarness, freshRemote, git, runRemote, startRemote } from './support/remote.js'

afterEach(killChildren)
afterAll(cleanupFixtures)

const GREEN = ['tests/b.test.mjs', 'tests/c.test.mjs']
const KEEP = { DVT_FAKE_KEEP: '1' }
const id = () => Math.random().toString(16).slice(2, 10)
// shaped like real tokens, made at run time so no token-shaped string is in this file
const GH = () => ['gh', 'p_', `Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1Qq0${id().slice(0, 6)}`].join('')
const NPM = () => ['np', 'm_', `A1b2C3d4E5f6G7h8I9j0K1l2M3n4${id()}`].join('')

/** The tree in the one run folder the fake target kept (under the top's own name). */
function runDir(dir: string): string {
  const runs = readdirSync(join(dir, 'target-root')).filter((f) => f.startsWith('run-'))
  expect(runs).toHaveLength(1)
  return join(dir, 'target-root', runs[0]!, basename(dir))
}

/** Every file under `root` holding `needle` (a link's own text counts; a link is never followed). */
function holding(root: string, needle: string): string[] {
  const out: string[] = []
  const walk = (rel: string) => {
    for (const name of readdirSync(join(root, rel))) {
      const r = rel === '' ? name : `${rel}/${name}`
      const st = lstatSync(join(root, r))
      if (st.isSymbolicLink()) {
        if (readlinkSync(join(root, r)).includes(needle)) out.push(r)
      } else if (st.isDirectory()) {
        if (name !== 'node_modules') walk(r)
      } else if (readFileSync(join(root, r), 'latin1').includes(needle)) out.push(r)
    }
  }
  if (existsSync(root)) walk('')
  return out
}

const gone = (dir: string) => expect(existsSync(join(dir, 'target-root')), 'nothing reached the target').toBe(false)
const pushed = (dir: string) => git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
const commit = (dir: string, msg: string) => {
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', msg)
}

function innerRepo(at: string, c: string): void {
  mkdirSync(at, { recursive: true })
  git(at, 'init', '-q')
  writeFileSync(join(at, 'x.js'), 'export const x = 1\n')
  writeFileSync(join(at, '.gitignore'), '/.env\n')
  git(at, 'add', '.')
  git(at, 'commit', '-q', '-m', 'inner')
  // (a) a .env the inner repo ignores, (b) one it does not
  writeFileSync(join(at, '.env'), `X=${c}a\n`)
  mkdirSync(join(at, 'conf'))
  writeFileSync(join(at, 'conf', '.env'), `X=${c}b\n`)
}

describe('P1-1: a nested repository or a submodule keeps the run here', () => {
  it('an untracked nested repository: the run is local, the line names it, nothing reaches the target', async () => {
    const c = `c4n${id()}`
    const dir = freshRemote()
    innerRepo(join(dir, 'vendor', 'lib'), c)
    const r = await runRemote(dir, { args: GREEN, env: KEEP })
    expect(r.calls).toEqual([])
    expect(r.code, r.output).toBe(0)
    expect(r.output).toMatch(/dvitest: this run stays here.*vendor\/lib/)
    expect(r.output).not.toContain(c)
    gone(dir)
  })

  it('a submodule: the run is local, the line names it, nothing reaches the target', async () => {
    const c = `c4s${id()}`
    const up = tempDir()
    git(up, 'init', '-q')
    writeFileSync(join(up, 'x.js'), 'export const x = 1\n')
    writeFileSync(join(up, '.gitignore'), '/.env\n')
    git(up, 'add', '.')
    git(up, 'commit', '-q', '-m', 'up')
    const dir = freshRemote()
    git(dir, '-c', 'protocol.file.allow=always', 'submodule', '-q', 'add', up, 'vendor/lib')
    git(dir, 'commit', '-q', '-m', 'sub')
    pushed(dir)
    writeFileSync(join(dir, 'vendor', 'lib', '.env'), `X=${c}a\n`)
    mkdirSync(join(dir, 'vendor', 'lib', 'conf'))
    writeFileSync(join(dir, 'vendor', 'lib', 'conf', '.env'), `X=${c}b\n`)
    const r = await runRemote(dir, { args: GREEN, env: KEEP })
    expect(r.calls).toEqual([])
    expect(r.code, r.output).toBe(0)
    expect(r.output).toMatch(/dvitest: this run stays here.*vendor\/lib/)
    expect(r.output).not.toContain(c)
    gone(dir)
  })

  it('CONTROL: the same repository inside an ignored folder goes; that folder is not sent; a plain untracked file arrives', async () => {
    const c = `c4i${id()}`
    const dir = freshRemote()
    innerRepo(join(dir, 'ignored', 'wt'), c)
    mkdirSync(join(dir, 'notes'))
    writeFileSync(join(dir, 'notes', 'plain.txt'), `p-${c}\n`)
    const r = await runRemote(dir, { args: GREEN, env: KEEP })
    expect(r.calls).toEqual(['probe t1', 'run t1'])
    expect(r.code, r.output).toBe(0)
    const sent = runDir(dir)
    expect(existsSync(join(sent, 'ignored'))).toBe(false)
    expect(holding(sent, `${c}a`)).toEqual([])
    expect(holding(sent, `${c}b`)).toEqual([])
    expect(holding(sent, `p-${c}`)).toEqual(['notes/plain.txt'])
  })
})

describe('P1-2, P2-5 and new commits: every file whose content is not on the remote branch is scanned', () => {
  it('a STAGED, never-committed .env keeps the run here; the line names the file and the rule', async () => {
    const c = `c4st${id()}`
    const dir = freshRemote()
    writeFileSync(join(dir, '.env'), `X=${c}\n`)
    git(dir, 'add', '.env')
    const r = await runRemote(dir, { args: GREEN, env: KEEP })
    expect(r.calls).toEqual([])
    expect(r.output).toMatch(/\.env \(name: \.env\)/)
    expect(r.output).not.toContain(c)
    gone(dir)
  })

  it('CONTROL: a staged plain file goes, and arrives', async () => {
    const c = `c4sp${id()}`
    const dir = freshRemote()
    writeFileSync(join(dir, 'notes.txt'), `${c}\n`)
    git(dir, 'add', 'notes.txt')
    const r = await runRemote(dir, { args: GREEN, env: KEEP })
    expect(r.calls).toEqual(['probe t1', 'run t1'])
    expect(holding(runDir(dir), c)).toEqual(['notes.txt'])
  })

  it('a MODIFIED tracked file with a token keeps the run here, and the token is never printed', async () => {
    const tok = GH()
    const dir = freshRemote()
    writeFileSync(join(dir, 'config.ini'), 'name=x\n')
    commit(dir, 'config')
    pushed(dir)
    writeFileSync(join(dir, 'config.ini'), `name=x\nkey=${tok}\n`)
    const r = await runRemote(dir, { args: GREEN, env: KEEP })
    expect(r.calls).toEqual([])
    expect(r.output).toMatch(/config\.ini \(content: GitHub token\)/)
    expect(r.output).not.toContain(tok)
    gone(dir)
  })

  it('CONTROL: the same file modified without a token goes, and its new content arrives', async () => {
    const c = `c4mod${id()}`
    const dir = freshRemote()
    writeFileSync(join(dir, 'config.ini'), 'name=x\n')
    commit(dir, 'config')
    pushed(dir)
    writeFileSync(join(dir, 'config.ini'), `name=${c}\n`)
    const r = await runRemote(dir, { args: GREEN, env: KEEP })
    expect(r.calls).toEqual(['probe t1', 'run t1'])
    expect(holding(runDir(dir), c)).toEqual(['config.ini'])
  })

  it('a tracked file git is told not to look at (skip-worktree), changed to hold a token, keeps the run here', async () => {
    const tok = GH()
    const dir = freshRemote()
    writeFileSync(join(dir, 'config.ini'), 'name=x\n')
    commit(dir, 'config')
    pushed(dir)
    git(dir, 'update-index', '--skip-worktree', 'config.ini')
    writeFileSync(join(dir, 'config.ini'), `name=x\nkey=${tok}\n`)
    const r = await runRemote(dir, { args: GREEN, env: KEEP })
    expect(r.calls).toEqual([])
    expect(r.output).toMatch(/config\.ini \(content: GitHub token\)/)
    gone(dir)
  })

  it('a modified tracked .npmrc with an _authToken keeps the run here', async () => {
    const tok = NPM()
    const dir = freshRemote()
    writeFileSync(join(dir, '.npmrc'), 'registry=https://registry.npmjs.org/\n')
    commit(dir, 'npmrc')
    pushed(dir)
    writeFileSync(join(dir, '.npmrc'), `registry=https://registry.npmjs.org/\n//registry.npmjs.org/:_authToken=${tok}\n`)
    const r = await runRemote(dir, { args: GREEN, env: KEEP })
    expect(r.calls).toEqual([])
    expect(r.output).toMatch(/\.npmrc \(name: \.npmrc\)/)
    expect(r.output).not.toContain(tok)
    gone(dir)
  })

  it('CONTROL: an unchanged tracked .npmrc (on the remote branch) does not stop the run, and arrives', async () => {
    const dir = freshRemote()
    writeFileSync(join(dir, '.npmrc'), 'registry=https://registry.npmjs.org/\n')
    commit(dir, 'npmrc')
    pushed(dir)
    const r = await runRemote(dir, { args: GREEN, env: KEEP })
    expect(r.calls).toEqual(['probe t1', 'run t1'])
    expect(holding(runDir(dir), 'registry.npmjs.org')).toEqual(['.npmrc'])
  })

  it('a token COMMITTED but not pushed keeps the run here', async () => {
    const tok = NPM()
    const dir = freshRemote()
    writeFileSync(join(dir, '.npmrc'), `//registry.npmjs.org/:_authToken=${tok}\n`)
    commit(dir, 'oops')
    const r = await runRemote(dir, { args: GREEN, env: KEEP })
    expect(r.calls).toEqual([])
    expect(r.output).toMatch(/\.npmrc \(name: \.npmrc\)/)
    expect(r.output).not.toContain(tok)
    gone(dir)
  })

  it('CONTROL: the same token already on the remote branch does not stop the run', async () => {
    const tok = NPM()
    const dir = freshRemote()
    writeFileSync(join(dir, '.npmrc'), `//registry.npmjs.org/:_authToken=${tok}\n`)
    commit(dir, 'already public')
    pushed(dir)
    const r = await runRemote(dir, { args: GREEN, env: KEEP })
    expect(r.calls).toEqual(['probe t1', 'run t1'])
    expect(r.code, r.output).toBe(0)
  })

  it('P1-B H3: with no remote branch, a COMMITTED .env with a token keeps the run here; one line says every file was scanned', async () => {
    const tok = GH()
    const dir = freshRemote()
    git(dir, 'update-ref', '-d', 'refs/remotes/origin/main')
    writeFileSync(join(dir, '.env'), `X=${tok}\n`)
    commit(dir, 'committed, never pushed')
    const r = await runRemote(dir, { args: GREEN, env: KEEP })
    expect(r.calls).toEqual([])
    expect(r.output).toMatch(/\.env \(name: \.env\)/)
    expect(r.output).toMatch(/dvitest: no remote ref to compare with — every file was scanned/)
    expect(r.output).not.toContain(tok)
    gone(dir)
  })

  it('CONTROL: the same tree, committed with no secret and no remote branch, goes and arrives', async () => {
    const c = `c4nr${id()}`
    const dir = freshRemote()
    git(dir, 'update-ref', '-d', 'refs/remotes/origin/main')
    writeFileSync(join(dir, 'notes.txt'), `${c}\n`)
    commit(dir, 'committed, never pushed')
    const r = await runRemote(dir, { args: GREEN, env: KEEP })
    expect(r.calls).toEqual(['probe t1', 'run t1'])
    expect(r.code, r.output).toBe(0)
    expect(r.output).toMatch(/dvitest: no remote ref to compare with — every file was scanned/)
    expect(holding(runDir(dir), c)).toEqual(['notes.txt'])
  })
})

describe('round 3: a known fixture string goes, a new one stays here; the line names file and rule only', () => {
  const FIX = 'tests/fixtures/auth.mjs'
  const withFixture = (tok: string) => {
    const dir = freshRemote()
    mkdirSync(join(dir, 'tests', 'fixtures'), { recursive: true })
    writeFileSync(join(dir, FIX), `export const fake = '${tok}'\n`)
    commit(dir, 'fixture')
    pushed(dir)
    return dir
  }

  it('an edited fixture file whose fake token is unchanged goes, and a new file with a copy of it goes', async () => {
    const tok = GH()
    const dir = withFixture(tok)
    writeFileSync(join(dir, FIX), `export const fake = '${tok}'\nexport const more = 1\n`)
    writeFileSync(join(dir, 'tests', 'fixtures', 'copy.mjs'), `export const t = '${tok}'\n`)
    const r = await runRemote(dir, { args: GREEN, env: KEEP })
    expect(r.calls).toEqual(['probe t1', 'run t1'])
    expect(r.code, r.output).toBe(0)
  })

  it('CONTROL: a NEW token in the edited fixture keeps the run here; the line names the file and the rule, and holds neither the token nor a prefix of it', async () => {
    const tok = GH()
    const fresh = GH()
    const dir = withFixture(tok)
    writeFileSync(join(dir, FIX), `export const fake = '${tok}'\nexport const other = '${fresh}'\n`)
    const r = await runRemote(dir, { args: GREEN, env: KEEP })
    expect(r.calls).toEqual([])
    expect(r.output).toMatch(/tests\/fixtures\/auth\.mjs \(content: GitHub token\)/)
    for (const t of [tok, fresh]) {
      expect(r.output).not.toContain(t)
      expect(r.output).not.toContain(t.slice(0, 10))
    }
    gone(dir)
  })

  it('NO REMOTE REF: a committed fixture token keeps the run here, and the line says there is no remote ref to compare with', async () => {
    const tok = GH()
    const dir = withFixture(tok)
    git(dir, 'update-ref', '-d', 'refs/remotes/origin/main')
    const r = await runRemote(dir, { args: GREEN, env: KEEP })
    expect(r.calls).toEqual([])
    expect(r.output).toMatch(/auth\.mjs \(content: GitHub token\) \(no remote ref to compare with/)
    expect(r.output).not.toContain(tok.slice(0, 10))
    gone(dir)
  })

  // the listing below races git's own background maintenance (`maintenance run --auto --detach`
  // after a commit takes `.git/objects/maintenance.lock`): the cells' repositories turn it off
  it('a commit in a cell repository starts no background maintenance; CONTROL: with it on, the same commit starts one', () => {
    const dir = freshRemote()
    const traced = (...a: string[]) => {
      const f = join(tempDir(), 'trace')
      const old = process.env.GIT_TRACE
      process.env.GIT_TRACE = f
      try {
        git(dir, ...a)
      } finally {
        if (old === undefined) delete process.env.GIT_TRACE
        else process.env.GIT_TRACE = old
      }
      return existsSync(f) ? readFileSync(f, 'utf8') : ''
    }
    expect(traced('commit', '-q', '--allow-empty', '-m', 'quiet')).not.toMatch(/maintenance run --auto/)
    expect(traced('-c', 'maintenance.auto=true', 'commit', '-q', '--allow-empty', '-m', 'loud')).toMatch(/maintenance run --auto/)
  })

  it("a remote run writes no file and no ref into the user's .git; CONTROL: the run went, with a changed file", async () => {
    const dir = freshRemote()
    writeFileSync(join(dir, 'tests', 'notes.txt'), `changed ${id()}\n`)
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', 'unpushed')
    writeFileSync(join(dir, 'tests', 'notes.txt'), `changed again ${id()}\n`)
    const state = () => {
      const files: string[] = []
      const walk = (d: string) => {
        for (const n of readdirSync(d)) {
          const p = join(d, n)
          if (lstatSync(p).isDirectory()) walk(p)
          else files.push(p.slice(dir.length))
        }
      }
      walk(join(dir, '.git'))
      return { files: files.sort(), refs: git(dir, 'for-each-ref') }
    }
    const before = state()
    const r = await runRemote(dir, { args: GREEN, env: KEEP })
    expect(r.calls).toEqual(['probe t1', 'run t1'])
    expect(r.code, r.output).toBe(0)
    expect(state()).toEqual(before)
  })
})

describe('round 4: what is sent is what is scanned, and a filter attribute keeps the run here', () => {
  // no global or system git config: a machine with git-lfs installed has a `filter.lfs.process`
  // there, which the cells' own git (and the fake target's `git reset`) would run
  const noGlobal = () => {
    const f = join(tempDir(), 'gitconfig')
    writeFileSync(f, '')
    return { GIT_CONFIG_GLOBAL: f, GIT_CONFIG_NOSYSTEM: '1' }
  }

  it('a redacting clean filter whose clean form of the working copy IS the base blob: a NEW token in it keeps the run here, named; nothing reaches the target', async () => {
    const tok = GH()
    const dir = freshRemote()
    git(dir, 'config', 'filter.redact.clean', 'sed "s/^TOKEN=.*/TOKEN=REDACTED/"')
    git(dir, 'config', 'filter.redact.smudge', 'cat')
    writeFileSync(join(dir, '.gitattributes'), 'app.cfg filter=redact\n')
    writeFileSync(join(dir, 'app.cfg'), 'TOKEN=REDACTED\n')
    commit(dir, 'redacted config')
    pushed(dir)
    writeFileSync(join(dir, 'app.cfg'), `TOKEN=${tok}\n`)
    const r = await runRemote(dir, { args: GREEN, env: KEEP })
    expect(r.calls).toEqual([])
    // round 6: a filter attribute is an item of the supported shape, checked before the scan, so the
    // line names the attribute; that the scan still finds the new token is pinned in remote-raw
    // ("a redacting filter: the working copy holds a NEW token ...")
    expect(r.output).toMatch(/dvitest: this run stays here.*app\.cfg \(filter=redact\)/)
    expect(r.output).not.toContain(tok.slice(0, 10))
    gone(dir)
  })

  it('a git-crypt-like filter on a file holding a secret no pattern knows keeps the run here; the line names the path and the attribute; nothing reaches the target', async () => {
    const secret = `launch code ${id()}-alpha-zulu`
    const dir = freshRemote()
    git(dir, 'config', 'filter.crypt.clean', 'tr A-Za-z N-ZA-Mn-za-m')
    git(dir, 'config', 'filter.crypt.smudge', 'tr A-Za-z N-ZA-Mn-za-m')
    writeFileSync(join(dir, '.gitattributes'), 'vault/* filter=crypt\n')
    mkdirSync(join(dir, 'vault'))
    writeFileSync(join(dir, 'vault', 'keys.conf'), `${secret}\n`)
    commit(dir, 'vault')
    pushed(dir)
    const r = await runRemote(dir, { args: GREEN, env: KEEP })
    expect(r.calls).toEqual([])
    expect(r.output).toMatch(/dvitest: this run stays here.*vault\/keys\.conf \(filter=crypt\)/)
    expect(r.output).not.toContain(secret)
    gone(dir)
  })

  it('CONTROL: an lfs-filtered file with a verified pointer goes, and its working bytes arrive', async () => {
    const env = noGlobal()
    const big = `big ${id()}\n`.repeat(4096)
    const dir = freshRemote()
    // the pointer as git-lfs commits it, then the file as git-lfs checks it out
    writeFileSync(join(dir, 'big.bin'), `version https://git-lfs.github.com/spec/v1\noid sha256:${createHash('sha256').update(big).digest('hex')}\nsize ${Buffer.byteLength(big)}\n`)
    writeFileSync(join(dir, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n')
    const g = (...a: string[]) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, env: { ...process.env, ...env }, stdio: 'ignore' })
    g('add', '-A')
    g('commit', '-q', '-m', 'lfs')
    pushed(dir)
    writeFileSync(join(dir, 'big.bin'), big)
    const r = await runRemote(dir, { args: GREEN, env: { ...KEEP, ...env } })
    expect(r.calls).toEqual(['probe t1', 'run t1'])
    expect(r.code, r.output).toBe(0)
    expect(readFileSync(join(runDir(dir), 'big.bin'), 'utf8')).toBe(big)
  })

  it('a blobless partial clone keeps the run here, and the line names it; CONTROL: a full clone of the same history goes', async () => {
    const up = freshRemote()
    // a blob of an older commit is not in a blobless clone
    writeFileSync(join(up, 'tests', 'notes.txt'), 'one\n')
    commit(up, 'second')
    writeFileSync(join(up, 'tests', 'notes.txt'), 'two\n')
    commit(up, 'third')
    git(up, 'config', 'uploadpack.allowFilter', 'true')
    for (const [how, args] of [
      ['partial', ['--filter=blob:none']],
      ['full', []],
    ] as const) {
      const dir = join(tempDir(), 'clone')
      git(up, '-c', 'protocol.file.allow=always', 'clone', '-q', ...args, `file://${up}`, dir)
      copyHarness(dir)
      writeFileSync(join(dir, 'tests', 'notes.txt'), `changed ${id()}\n`)
      const r = await runRemote(dir, { args: GREEN, env: KEEP })
      if (how === 'partial') {
        expect(r.calls).toEqual([])
        expect(r.output).toMatch(/dvitest: this run stays here.*partial clone/)
        expect(r.output).not.toMatch(/could not list the tree/)
        gone(dir)
      } else {
        expect(r.calls, r.output).toEqual(['probe t1', 'run t1'])
        expect(r.code, r.output).toBe(0)
      }
    }
  })
})

describe('what is never sent, and links', () => {
  it('an ignored file is not sent, also one with a backslash in its name; CONTROL: an untracked file arrives', async () => {
    const c = `c4ig${id()}`
    const dir = freshRemote()
    writeFileSync(join(dir, 'debug.log'), `${c}\n`)
    writeFileSync(join(dir, 'a\\b.log'), `${c}\n`)
    writeFileSync(join(dir, 'notes.txt'), `n-${c}\n`)
    const r = await runRemote(dir, { args: GREEN, env: KEEP })
    expect(r.calls).toEqual(['probe t1', 'run t1'])
    const sent = runDir(dir)
    expect(holding(sent, c).filter((f) => f !== 'notes.txt')).toEqual([])
    expect(existsSync(join(sent, 'a\\b.log'))).toBe(false)
    expect(holding(sent, `n-${c}`)).toEqual(['notes.txt'])
  })

  it('a tracked link to a file outside the tree that holds a token keeps the run here, naming the link, and nothing is sent', async () => {
    const tok = GH()
    const outside = tempDir()
    writeFileSync(join(outside, 'far.txt'), `${tok}\n`)
    const dir = freshRemote()
    symlinkSync(join(outside, 'far.txt'), join(dir, 'link-out'))
    // on the remote branch: the link is not scanned, so only how it is copied keeps the token out
    commit(dir, 'a link')
    pushed(dir)
    const r = await runRemote(dir, { args: GREEN, env: KEEP })
    expect(r.calls).toEqual([])
    expect(r.output).toMatch(/this run stays here — a sent link does not keep to the link rule.*: link-out \(absolute\)\./)
    expect(r.output).not.toContain(tok)
  })
})

describe('P2-1: the policy is asked per target, before any call to it', () => {
  const auto = { route: 'auto', queue: { budget: 1 } }
  async function held(dir: string): Promise<void> {
    const hold = await holder('dvitest', join(dir, 'queue'), { budget: 1 })
    const fast = await holder('dvitest', join(dir, 'queue'), { budget: 1, fast: true })
    expect(hold.answer.held && fast.answer.held).toBe(true)
  }
  const calls = (dir: string) => (existsSync(join(dir, 'out.policy')) ? readFileSync(join(dir, 'out.policy'), 'utf8').split('\n').filter(Boolean) : [])

  it('t1 refuses, t2 admits: two calls, t1 never called, the run goes to t2', async () => {
    const dir = freshRemote({ targets: 2, seam: true, opts: auto })
    await held(dir)
    const r = await runRemote(dir, { args: GREEN, env: { DVITEST_TARGET: '', DVT_POLICY_REFUSE: 't1', DVT_POLICY_LOG: join(dir, 'out.policy') } })
    expect(r.code, r.output).toBe(0)
    expect(calls(dir)).toEqual(['call 2 t1', 'call 2 t2'])
    expect(r.calls).toEqual(['probe t2', 'run t2'])
    expect(r.admits.filter((a) => a.remote)).toMatchObject([{ remote: 't2' }])
  })

  it('every target refuses: the run is refused, one refused row, no transport call', async () => {
    const dir = freshRemote({ targets: 2, seam: true, opts: auto })
    await held(dir)
    const r = await runRemote(dir, { args: GREEN, env: { DVITEST_TARGET: '', DVT_POLICY_REFUSE: 't1,t2', DVT_POLICY_LOG: join(dir, 'out.policy') } })
    expect(r.code).not.toBe(0)
    expect(calls(dir)).toEqual(['call 2 t1', 'call 2 t2'])
    expect(r.calls).toEqual([])
    expect(r.admits.filter((a) => a.refused)).toHaveLength(1)
    expect(r.globalSetup).toBe(0)
  })

  it('CONTROL: t1 admits: one call, the run goes to t1', async () => {
    const dir = freshRemote({ targets: 2, seam: true, opts: auto })
    await held(dir)
    const r = await runRemote(dir, { args: GREEN, env: { DVITEST_TARGET: '', DVT_POLICY_LOG: join(dir, 'out.policy') } })
    expect(r.code, r.output).toBe(0)
    expect(calls(dir)).toEqual(['call 2 t1'])
    expect(r.calls).toEqual(['probe t1', 'run t1'])
  })
})

describe('P2-3: a branch named with #, + or @', () => {
  for (const branch of ['fix/#12', 'a+b', 'x@y']) {
    it(`"${branch}" runs there, on the same branch name`, async () => {
      const dir = freshRemote()
      git(dir, 'checkout', '-q', '-b', branch)
      writeFileSync(
        join(dir, 'tests', 'branch.test.mjs'),
        `import { execFileSync } from 'node:child_process'
import { expect, it } from 'vitest'
it('is on the branch', () => {
  expect(execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim()).toBe(${JSON.stringify(branch)})
})
`,
      )
      const r = await runRemote(dir, { args: ['tests/branch.test.mjs'] })
      expect(r.calls).toEqual(['probe t1', 'run t1'])
      expect(r.code, r.output).toBe(0)
      expect(r.globalSetup).toBe(0)
    })
  }
})

describe('A-1: an allowed variable whose value looks like a credential', () => {
  it('keeps the run here; the line and the local row name the variable and the rule, never the value', async () => {
    const pw = `c4pw${id()}`
    const dir = freshRemote({ opts: { env: ['C4_URL'] } })
    const r = await runRemote(dir, { args: GREEN, env: { C4_URL: `postgres://app:${pw}@db/x` } })
    expect(r.calls).toEqual([])
    expect(r.code, r.output).toBe(0)
    expect(r.output).toMatch(/C4_URL \(content: credential in a URL\)/)
    expect(r.output).not.toContain(pw)
    const row = r.admits.find((a) => a.slot === 'normal')
    expect(row?.stayedHere).toMatch(/C4_URL/)
    expect(JSON.stringify(r.admits)).not.toContain(pw)
  })

  it('CONTROL: a plain value goes', async () => {
    const dir = freshRemote({ opts: { env: ['C4_URL'] } })
    const r = await runRemote(dir, { args: GREEN, env: { C4_URL: 'http://db/x' } })
    expect(r.calls).toEqual(['probe t1', 'run t1'])
  })
})

const SLOW_TEST = `import { appendFileSync } from 'node:fs'
import { it } from 'vitest'
it('waits', async () => {
  appendFileSync(process.env.DVT_PIDS, process.pid + '\\n')
  await new Promise((r) => setTimeout(r, 60_000))
}, 120_000)
`

describe('no temp folder and no staged tree is left, on any path (P2-3, review condition 5)', () => {
  /** What dvitest left: its temp folders, and the files under its staging folder (a lock file is
   *  not a tree). */
  const left = (dir: string) => {
    const tmp = readdirSync(join(dir, 'tmp')).filter((n) => n.startsWith('dvitest-'))
    const stage = join(dir, 'target-cache', 'stage')
    const staged = holding(stage, '').filter((f) => !f.endsWith('.lock'))
    return { tmp, staged }
  }
  const setup = () => {
    const dir = freshRemote()
    mkdirSync(join(dir, 'tmp'))
    return dir
  }
  const env = (dir: string, part?: string, stall?: number) => ({
    TMPDIR: join(dir, 'tmp'),
    ...(part === undefined ? {} : { DVT_FAKE_T1: part }),
    ...(stall === undefined ? {} : { DVT_FAKE_STALL_MS: String(stall) }),
  })

  for (const [what, part, code, stall] of [
    ['a whole result', undefined, 0, undefined],
    ['a red result', 'garble', 1, undefined],
    ['a throw (before the start: the run stays here)', 'throw', 0, undefined],
    ['a lost connection after the start', 'die-after', 1, undefined],
    // the event loop here runs late (a busy host): the run on the target ends before the fake's kill
    ['a lost connection after the start, the event loop here running late', 'die-after', 1, 3_000],
  ] as const) {
    it(what, async () => {
      const dir = setup()
      const r = await runRemote(dir, { args: GREEN, env: env(dir, part, stall) })
      expect(r.calls).toEqual(['probe t1', 'run t1'])
      expect(r.timedOut, r.output).toBe(false)
      expect(r.code === 0 ? 0 : 1, r.output).toBe(code)
      if (code === 1) expect(r.output).toMatch(/dvitest: target "t1": .*the run is RED/)
      expect(left(dir)).toEqual({ tmp: [], staged: [] })
    })
  }

  it('Ctrl-C; CONTROL: while the run is away, the temp folder and the staged tree exist', async () => {
    const dir = setup()
    const pids = join(dir, 'target-pids')
    writeFileSync(join(dir, 'tests', 'slow.test.mjs'), SLOW_TEST)
    const f = join(dir, 'vitest.config.mjs')
    writeFileSync(f, readFileSync(f, 'utf8').replace('"env":{', `"env":{"DVT_PIDS":${JSON.stringify(pids)},`))
    const s = startRemote(dir, { args: ['tests/slow.test.mjs'], env: env(dir), timeoutMs: 60_000 })
    await waitFor(() => existsSync(pids) && readFileSync(pids, 'utf8').trim() !== '', 30_000, 'the slow test on the target')
    const during = left(dir)
    expect(during.tmp.length).toBeGreaterThan(0)
    expect(during.staged.length).toBeGreaterThan(0)
    s.child.kill('SIGINT')
    const r = await s.done
    expect(r.code).not.toBe(0)
    expect(left(dir)).toEqual({ tmp: [], staged: [] })
  })
})

describe('A-P1: the spec list read for the route is not kept (a later plugin sets the include)', () => {
  const url = (f: string) => JSON.stringify(pathToFileURL(join(REPO, 'test', 'support', f)).href)
  const BOTH = ['many/**/*.test.mjs', 'two/**/*.test.mjs']
  const TWO = ['two/**/*.test.mjs']
  const ALL = [...Array.from({ length: 12 }, (_, i) => `many/f${String(i + 1).padStart(2, '0')}.test.mjs`), 'two/g1.test.mjs', 'two/g2.test.mjs']

  function laterFixture(mode: 'narrow' | 'widen', targets: boolean): string {
    const dir = freshQueueFixture()
    const [config, final] = mode === 'narrow' ? [BOTH, TWO] : [TWO, BOTH]
    writeFileSync(join(dir, 'names.mjs'), [
      `import { appendFileSync } from 'node:fs'`,
      `import { relative } from 'node:path'`,
      `export default class Names { onTestModuleEnd(m) { appendFileSync(${JSON.stringify(join(dir, 'names.log'))}, relative(${JSON.stringify(dir)}, m.moduleId) + '\\n') } }`,
    ].join('\n'))
    const opts = targets ? `{ route: 'auto', queue: { budget: 4 }, targets: [{ name: 't1', transport: localTransport() }] }` : `{ queue: { budget: 4 } }`
    writeFileSync(join(dir, 'vitest.config.mjs'), [
      `import { defineConfig } from 'vitest/config'`,
      `import { witnessPlugin } from ${url('witness.mjs')}`,
      `import { localTransport } from ${url('local-transport.mjs')}`,
      `const later = { name: 'later', configureVitest({ project }) { project.config.include = ${JSON.stringify(final)} } }`,
      `export default defineConfig({`,
      `  plugins: [witnessPlugin(${opts}), later],`,
      `  test: { include: ${JSON.stringify(config)}, globalSetup: ['./global-setup.mjs'] },`,
      `})`,
    ].join('\n'))
    return dir
  }

  async function names(mode: 'narrow' | 'widen', targets: boolean): Promise<{ files: string[]; output: string }> {
    const dir = laterFixture(mode, targets)
    const r = await runFixture(dir, { reporters: ['--reporter=default', `--reporter=${join(dir, 'names.mjs')}`], env: { DVT_TRANSPORT_LOG: join(dir, 'out.transport') } })
    expect(r.code, r.output).toBe(0)
    expect(existsSync(join(dir, 'out.transport')), 'no transport call').toBe(false)
    const log = join(dir, 'names.log')
    return { files: existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).sort() : [], output: r.output }
  }

  it('narrowed: the same files as with no targets', async () => {
    const without = await names('narrow', false)
    expect(without.files, 'CONTROL: no targets').toEqual(['two/g1.test.mjs', 'two/g2.test.mjs'])
    const withTargets = await names('narrow', true)
    expect(withTargets.files).toEqual(without.files)
  }, 120_000)

  it('widened: the same files as with no targets', async () => {
    const without = await names('widen', false)
    expect(without.files, 'CONTROL: no targets').toEqual(ALL)
    const withTargets = await names('widen', true)
    expect(withTargets.files).toEqual(without.files)
  }, 120_000)
})

describe('doc names: a doc file with a credential-like name gets the content scan, not the name rule', () => {
  /** A repository with one commit, which is the remote branch too. `files` go into that commit. */
  function docRepo(files: Record<string, string> = {}): string {
    const dir = tempDir()
    git(dir, 'init', '-q')
    git(dir, 'config', 'maintenance.auto', 'false')
    git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/main')
    writeFileSync(join(dir, 'a.txt'), 'hello\n')
    for (const [f, c] of Object.entries(files)) {
      mkdirSync(join(dir, f, '..'), { recursive: true })
      writeFileSync(join(dir, f), c)
    }
    commit(dir, 'first')
    pushed(dir)
    return dir
  }
  const put = (dir: string, f: string, c: string) => {
    mkdirSync(join(dir, f, '..'), { recursive: true })
    writeFileSync(join(dir, f), c)
  }
  const findings = (dir: string) => prepareSend(dir, git(dir, 'rev-parse', 'refs/remotes/origin/main').trim(), tempDir(), tempDir()).findings
  const CLEAN = '# How to keep secrets\n\nPut each token in your secret store, never in the tree.\n'

  it('docs/secrets.md, credentials.md, SECRETS.MD and a .mdx, .rst and .adoc doc with clean content pass', () => {
    const dir = docRepo()
    for (const f of ['docs/secrets.md', 'credentials.md', 'SECRETS.MD', 'docs/token-guide.mdx', 'docs/api-token.rst', 'guide/secret-handling.adoc']) put(dir, f, CLEAN)
    expect(findings(dir)).toEqual([])
  })

  it('the same doc with a new GitHub token is a finding: the content scan is reached', () => {
    const dir = docRepo()
    put(dir, 'docs/secrets.md', `${CLEAN}\nexample: ${GH()}\n`)
    expect(findings(dir)).toEqual([{ file: 'docs/secrets.md', rule: 'content: GitHub token' }])
  })

  it('CONTROLS: every other extension, and every exact name rule, still stop a file by its name', () => {
    const dir = docRepo()
    const want: [string, string][] = [
      ['.env.md', 'name: .env.*'],
      ['.env.secret.md', 'name: .env.*'],
      ['credentials.json', 'name: credentials*'],
      ['secrets.txt', 'name: *secret*'],
      ['src/secrets.ts', 'name: *secret*'],
      ['src/token-census.ts', 'name: *token*'],
      ['token.txt', 'name: *token*'],
    ]
    for (const [f] of want) put(dir, f, CLEAN)
    expect(findings(dir)).toEqual(want.map(([file, rule]) => ({ file, rule })))
  })

  it('D1: a doc name with a second extension, and a doc whose bytes are not UTF-8 text, keep the name rule; CONTROL: clean secrets.md, credentials.md and token-rotation.md pass', () => {
    const dir = docRepo()
    for (const f of ['credentials.json.md', 'secrets.env.md', 'id_token.json.mdx']) put(dir, f, CLEAN)
    writeFileSync(join(dir, 'secrets-nul.md'), Buffer.concat([Buffer.from(CLEAN), Buffer.from([0]), Buffer.from('more\n')]))
    writeFileSync(join(dir, 'token-bad.md'), Buffer.concat([Buffer.from(CLEAN), Buffer.from([0xc3, 0x28])]))
    writeFileSync(join(dir, 'token-wide.md'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(CLEAN, 'utf16le')]))
    for (const f of ['ctl/secrets.md', 'ctl/credentials.md', 'ctl/token-rotation.md']) put(dir, f, CLEAN)
    expect(findings(dir)).toEqual([
      { file: 'credentials.json.md', rule: 'name: credentials*' },
      { file: 'id_token.json.mdx', rule: 'name: *token*' },
      { file: 'secrets-nul.md', rule: 'name: *secret*' },
      { file: 'secrets.env.md', rule: 'name: *secret*' },
      { file: 'token-bad.md', rule: 'name: *token*' },
      { file: 'token-wide.md', rule: 'name: *token*' },
    ])
  })

  it('D2: a doc whose name meets another name rule in any case keeps the wildcard rules; CONTROL: SECRETS.MD passes', () => {
    const dir = docRepo()
    for (const f of ['.ENV.secret.MD', 'ID_RSA-token.MD', 'SECRETS.MD']) put(dir, f, CLEAN)
    expect(findings(dir)).toEqual([
      { file: '.ENV.secret.MD', rule: 'name: *secret*' },
      { file: 'ID_RSA-token.MD', rule: 'name: *token*' },
    ])
  })

  it('a LINK named secrets.md is a finding by its name; CONTROL: its regular-file twin with clean content passes', () => {
    const dir = docRepo()
    writeFileSync(join(dir, 'plain.txt'), CLEAN)
    symlinkSync('plain.txt', join(dir, 'secrets.md'))
    put(dir, 'docs/secrets.md', CLEAN)
    expect(findings(dir)).toEqual([{ file: 'secrets.md', rule: 'name: *secret*' }])
  })

  it('a doc whose first token is known on the remote branch and whose second is new is a finding; CONTROL: with the known one alone it passes', () => {
    const tok = GH()
    const dir = docRepo({ 'docs/token-guide.md': `${CLEAN}\nexample: ${tok}\n` })
    put(dir, 'docs/token-guide.md', `${CLEAN}\nexample: ${tok}\nmore text\n`)
    expect(findings(dir), 'CONTROL: only the known token').toEqual([])
    put(dir, 'docs/token-guide.md', `${CLEAN}\nexample: ${tok}\nanother: ${GH()}\n`)
    expect(findings(dir)).toEqual([{ file: 'docs/token-guide.md', rule: 'content: GitHub token' }])
  })

  it('a remote run with a clean docs/secrets.md goes, and the doc arrives', async () => {
    const c = `c4doc${id()}`
    const dir = freshRemote()
    put(dir, 'docs/secrets.md', `${CLEAN}${c}\n`)
    const r = await runRemote(dir, { args: GREEN, env: KEEP })
    expect(r.calls, r.output).toEqual(['probe t1', 'run t1'])
    expect(holding(runDir(dir), c)).toEqual(['docs/secrets.md'])
  })
})

describe('names on the base: a source file the merge base holds by its name gets the content scan, not the wildcard name rules', () => {
  /** A repository with one commit, which is the remote branch too. `files` go into that commit. */
  function baseRepo(files: Record<string, string | Buffer> = {}): string {
    const dir = tempDir()
    git(dir, 'init', '-q')
    git(dir, 'config', 'maintenance.auto', 'false')
    git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/main')
    writeFileSync(join(dir, 'a.txt'), 'hello\n')
    for (const [f, c] of Object.entries(files)) put(dir, f, c)
    commit(dir, 'first')
    pushed(dir)
    return dir
  }
  const put = (dir: string, f: string, c: string | Buffer) => {
    mkdirSync(join(dir, f, '..'), { recursive: true })
    writeFileSync(join(dir, f), c)
  }
  const remoteOf = (dir: string) => git(dir, 'rev-parse', 'refs/remotes/origin/main').trim()
  const findings = (dir: string, remote: string | null = remoteOf(dir)) => prepareSend(dir, remote, tempDir(), tempDir()).findings
  const OLD = 'export const store = new Map<string, string>()\n'
  const NEW = 'export const store = new Map<string, string>()\nexport const size = () => store.size\n'
  const SOURCES = ['src/secret-store.ts', 'test/token-cache.test.ts', 'lib/credentials_reader.py', 'app/SecretPanel.JSX', 'types/token.d.ts']

  it('a changed source file the base holds, with clean content, passes; CONTROL: the same names as NEW files stay by name', () => {
    const dir = baseRepo(Object.fromEntries(SOURCES.map((f) => [f, OLD])))
    for (const f of SOURCES) put(dir, f, NEW)
    expect(findings(dir)).toEqual([])
    const ctl = baseRepo()
    for (const f of SOURCES) put(ctl, f, NEW)
    expect(findings(ctl).map((f) => f.file).sort()).toEqual([...SOURCES].sort())
  })

  it('the same file with a NEW GitHub token is a finding: the content scan is reached', () => {
    const dir = baseRepo({ 'src/secret-store.ts': OLD })
    put(dir, 'src/secret-store.ts', `${NEW}export const t = '${GH()}'\n`)
    expect(findings(dir)).toEqual([{ file: 'src/secret-store.ts', rule: 'content: GitHub token' }])
  })

  it('data and config files keep the name rule on the base too; CONTROL: a source file beside them passes', () => {
    const data: [string, string][] = [
      ['config/secrets.yml', 'name: *secret*'],
      ['credentials.json', 'name: credentials*'],
      ['token.txt', 'name: *token*'],
      ['deploy/secret.tf', 'name: *secret*'],
      ['SECRETS', 'name: *secret*'],
      ['keys/secret.json.ts', 'name: *secret*'],
    ]
    const dir = baseRepo({ ...Object.fromEntries(data.map(([f]) => [f, OLD])), 'src/secret-store.ts': OLD })
    for (const [f] of data) put(dir, f, NEW)
    put(dir, 'src/secret-store.ts', NEW)
    expect(findings(dir)).toEqual(data.map(([file, rule]) => ({ file, rule })).sort((a, b) => (a.file < b.file ? -1 : 1)))
  })

  it('every other name rule, in any case, still stops a file the base holds; CONTROL: src/secret-store.ts passes', () => {
    const dir = baseRepo({ 'certs/server.pem': OLD, 'ID_RSA-token.ts': OLD, 'src/secret-store.ts': OLD })
    for (const f of ['certs/server.pem', 'ID_RSA-token.ts', 'src/secret-store.ts']) put(dir, f, NEW)
    expect(findings(dir)).toEqual([
      { file: 'ID_RSA-token.ts', rule: 'name: *token*' },
      { file: 'certs/server.pem', rule: 'name: *.pem' },
    ])
  })

  it('a path the base holds as a LINK does not count; CONTROL: the same path held as a regular file passes', () => {
    const dir = baseRepo()
    writeFileSync(join(dir, 'plain.txt'), OLD)
    mkdirSync(join(dir, 'src'), { recursive: true })
    symlinkSync('../plain.txt', join(dir, 'src', 'api-token.ts'))
    commit(dir, 'link')
    pushed(dir)
    unlinkSync(join(dir, 'src', 'api-token.ts'))
    put(dir, 'src/api-token.ts', NEW)
    expect(findings(dir)).toEqual([{ file: 'src/api-token.ts', rule: 'name: *token*' }])
    const ctl = baseRepo({ 'src/api-token.ts': OLD })
    put(ctl, 'src/api-token.ts', NEW)
    expect(findings(ctl)).toEqual([])
  })

  it('on the base, bytes that are not text, and a link in the branch, keep the name rule', () => {
    const dir = baseRepo({ 'src/secret-store.ts': OLD, 'src/token-map.ts': OLD })
    put(dir, 'src/secret-store.ts', Buffer.concat([Buffer.from(NEW), Buffer.from([0]), Buffer.from('x\n')]))
    unlinkSync(join(dir, 'src', 'token-map.ts'))
    symlinkSync('../a.txt', join(dir, 'src', 'token-map.ts'))
    expect(findings(dir)).toEqual([
      { file: 'src/secret-store.ts', rule: 'name: *secret*' },
      { file: 'src/token-map.ts', rule: 'name: *token*' },
    ])
  })

  it('the MERGE BASE decides, not what is tracked here: a file on a commit not pushed, and one the remote added after the merge base, stay by name', () => {
    const dir = baseRepo()
    put(dir, 'src/secret-local.ts', NEW)
    commit(dir, 'local, not pushed')
    expect(findings(dir)).toEqual([{ file: 'src/secret-local.ts', rule: 'name: *secret*' }])
    const late = baseRepo()
    const first = git(late, 'rev-parse', 'HEAD').trim()
    put(late, 'src/secret-late.ts', OLD)
    commit(late, 'on the remote only')
    pushed(late)
    git(late, 'reset', '-q', '--hard', first)
    put(late, 'src/secret-late.ts', NEW)
    expect(findings(late)).toEqual([{ file: 'src/secret-late.ts', rule: 'name: *secret*' }])
  })

  it('a path whose base blob is a Git LFS pointer does not count (the remote has the pointer, not the content)', () => {
    const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\nsize 12\n`
    const dir = baseRepo({ 'src/secret-store.ts': pointer })
    put(dir, 'src/secret-store.ts', NEW)
    expect(findings(dir)).toEqual([{ file: 'src/secret-store.ts', rule: 'name: *secret*' }])
  })

  // a pointer may carry extension lines before its oid, and may be up to 1023 bytes (the LFS spec)
  const lfsPointer = (bytes: number, hex = 64): string => {
    const at = (k: number): string => `version https://git-lfs.github.com/spec/v1\next-0-${'x'.repeat(k)} sha256:${'b'.repeat(hex)}\noid sha256:${'a'.repeat(64)}\nsize 12\n`
    const k = bytes - at(0).length
    expect(k).toBeGreaterThanOrEqual(1)
    return at(k)
  }
  it.each([
    ['with an extension line, of 200 bytes or less', 190, 40],
    ['of 1023 bytes, the largest the LFS spec allows', 1023, 64],
  ])('a path whose base blob is a Git LFS pointer %s does not count either', (_, bytes, hex) => {
    const pointer = lfsPointer(bytes, hex)
    expect(Buffer.byteLength(pointer)).toBe(bytes)
    const dir = baseRepo({ 'src/secret-store.ts': pointer })
    put(dir, 'src/secret-store.ts', NEW)
    expect(findings(dir)).toEqual([{ file: 'src/secret-store.ts', rule: 'name: *secret*' }])
  })

  it('CONTROL: a base blob of 1024 bytes is no LFS pointer, even with a pointer version line, so it counts', () => {
    const blob = lfsPointer(1024)
    expect(Buffer.byteLength(blob)).toBe(1024)
    const dir = baseRepo({ 'src/secret-store.ts': blob })
    put(dir, 'src/secret-store.ts', NEW)
    expect(findings(dir)).toEqual([])
  })

  it('CONTROL: a base source file whose text only starts like a pointer line still counts', () => {
    const dir = baseRepo({ 'src/secret-store.ts': `// version https://git-lfs.github.com/spec/v1\n${OLD}` })
    put(dir, 'src/secret-store.ts', NEW)
    expect(findings(dir)).toEqual([])
  })

  it('with no remote branch every name rule applies', () => {
    const dir = baseRepo({ 'src/secret-store.ts': OLD })
    put(dir, 'src/secret-store.ts', NEW)
    expect(findings(dir, null)).toEqual([{ file: 'src/secret-store.ts', rule: 'name: *secret*' }])
  })

  it('a remote run with a changed src/secret-store.ts the base holds goes, and the file arrives', async () => {
    const c = `c4src${id()}`
    const dir = freshRemote()
    put(dir, 'src/secret-store.ts', OLD)
    commit(dir, 'store')
    pushed(dir)
    put(dir, 'src/secret-store.ts', `${NEW}// ${c}\n`)
    const r = await runRemote(dir, { args: GREEN, env: KEEP })
    expect(r.calls, r.output).toEqual(['probe t1', 'run t1'])
    expect(holding(runDir(dir), c)).toEqual(['src/secret-store.ts'])
  })
})

describe('code values and env templates: a value that is code, and an env template the base holds, are not secrets', () => {
  function baseRepo(files: Record<string, string | Buffer> = {}): string {
    const dir = tempDir()
    git(dir, 'init', '-q')
    git(dir, 'config', 'maintenance.auto', 'false')
    git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/main')
    writeFileSync(join(dir, 'a.txt'), 'hello\n')
    for (const [f, c] of Object.entries(files)) put(dir, f, c)
    commit(dir, 'first')
    pushed(dir)
    return dir
  }
  const put = (dir: string, f: string, c: string | Buffer) => {
    mkdirSync(join(dir, f, '..'), { recursive: true })
    writeFileSync(join(dir, f), c)
  }
  const findings = (dir: string) => prepareSend(dir, git(dir, 'rev-parse', 'refs/remotes/origin/main').trim(), tempDir(), tempDir()).findings
  const hashes = (entry as unknown as { secretMatchHashes: (b: Buffer, path?: string) => string[] }).secretMatchHashes
  // a made-up value of 22 letters and digits, made at run time
  const V = () => `Q7w${id()}Rt5${id()}`.slice(0, 22)
  const CODE = 'const to' + 'ken = said.value.replace(/\\s+/g, "");\n'
  const AS = 'content: assigned secret'

  it('a value that is a call in a source file is code: no finding; CONTROL: the same line in other files is one', () => {
    const dir = baseRepo()
    put(dir, 'src/login.ts', CODE)
    expect(findings(dir)).toEqual([])
    const call = baseRepo()
    put(call, 'src/login.ts', 'const apiTo' + 'ken = decodeTo' + 'kenFromHeader(req)\n')
    expect(findings(call), 'one name, then a call').toEqual([])
    const callCtl = baseRepo()
    put(callCtl, 'run.sh', 'const apiTo' + 'ken = decodeTo' + 'kenFromHeader(req)\n')
    expect(findings(callCtl), 'the call line outside a source file').toEqual([{ file: 'run.sh', rule: AS }])
    for (const f of ['run.sh', 'notes.txt', 'conf', 'data.json', 'config.json.ts']) {
      const ctl = baseRepo()
      put(ctl, f, CODE)
      expect(findings(ctl), f).toEqual([{ file: f, rule: AS }])
    }
  })

  it('a dotted name is code in a source file; a long segment (a JWT-like value) is not', () => {
    const dir = baseRepo()
    put(dir, 'src/env.py', 'api_to' + 'ken = settings.github.reviewer_to' + 'ken_name\n')
    expect(findings(dir)).toEqual([])
    const jwt = baseRepo()
    put(jwt, 'src/env.py', `API_TOKEN = eyJ${'a'.repeat(33)}.${'b'.repeat(40)}.${'c'.repeat(20)}\n`)
    expect(findings(jwt)).toEqual([{ file: 'src/env.py', rule: AS }])
    const ctl = baseRepo()
    put(ctl, 'env.sh', 'api_to' + 'ken=settings.github.reviewer_to' + 'ken_name\n')
    expect(findings(ctl)).toEqual([{ file: 'env.sh', rule: AS }])
  })

  it.each([
    ['a double-quoted value', (v: string) => `const apiToken = "${v}"\n`],
    ["a single-quoted value", (v: string) => `const apiToken = '${v}'\n`],
    ['a quoted chain of names', (v: string) => `const apiToken = "cfg.store.${v}"\n`],
    ['env text in a template literal', (v: string) => `const env = \`\nDB_PASSWORD=${v}\n\`\n`],
    ['a comment', (v: string) => `// SECRET_KEY: ${v}\n`],
  ])('in a source file %s is still a finding', (_, line) => {
    const dir = baseRepo()
    put(dir, 'src/conf.ts', line(V()))
    expect(findings(dir)).toEqual([{ file: 'src/conf.ts', rule: AS }])
  })

  // a made-up value in the shape of a bot token: three parts, the first 24 characters of mixed case and digits
  const BOT = () => `MTk${'4Nj'.repeat(3)}${id().slice(0, 4)}Q4Xy.Cl2FMQ.ZnCjm1XVW7vRze4b7Cq4se7kKWs`
  const Q3 = '"'.repeat(3)
  it.each([
    ['a dotted token in a // comment', 'src/bot.ts', () => `// DISCORD_TOKEN=${BOT()}\n`],
    ['a dotted token in a docstring', 'src/bot.py', () => `${Q3}\nbot_token=${BOT()}\n${Q3}\n`],
    ['a dotted passphrase in a # comment', 'src/admin.py', () => '# admin_pa' + 'ssword=correct.horse.battery.staple\n'],
    ['a chain of names with an env-style key', 'src/env.py', () => 'API_TO' + 'KEN = settings.github.reviewer_to' + 'ken_name\n'],
    ['env text in a string on the line', 'src/s.ts', () => 'const s = "api_to' + 'ken=abcd.efghijklmnopqrs"\n'],
    ['env text in a template literal on the line', 'src/s.ts', () => 'const e = `db_pa' + 'ssword=abcd.efghijklmnopqrs`\n'],
    ['a call in a comment', 'src/c.ts', () => '// ap' + 'i_key=abcd1234efgh5678ijkl(prod)\n'],
    ['a call of a random-looking name', 'src/c.ts', () => 'const ap' + 'iKey = abcd1234EFGH5678ijkl(x)\n'],
    ['a short chain that starts like a JWT', 'src/env.py', () => 'api_to' + 'ken = eyJabc.defghijk.lmnop\n'],
    ['a dotted value with other characters', 'src/env.py', () => 'api_to' + 'ken = abcd-efgh.ijkl/mnop\n'],
    ['env text in a string after a quote of another kind', 'src/s.ts', () => `log("don't"); const env = 'db_pa${''}ssword=abcd.efgh.ijkl.mnop'\n`],
    ['env text in a string with an escaped quote', 'src/s.ts', () => 'const s = "say \\"api_to' + 'ken=abcd.efgh.ijkl.mnop\\""\n'],
    ['env text in a string after a quote in a regular expression', 'src/s.ts', () => `s.replace(/"/g, ''); t = "api_to${''}ken=abcd.efgh.ijkl.mnop"\n`],
    ['env text in a single-quoted string', 'src/s.ts', () => "const s = 'api_to" + "ken=abcd.efghijklmnopqrs'\n"],
    ['a value in a /* comment', 'src/c.ts', () => '/* ap' + 'i_key=abcd.efgh.ijkl.mnop */\n'],
    ['a value in a doc comment line', 'src/c.ts', () => ' * api_to' + 'ken=abcd.efgh.ijkl.mnop\n'],
    ['one name, not a call, on a line of a template literal', 'src/s.ts', () => 'const env = `\nap' + 'i_key=deadbeefdeadbeefdeadbeef\n`\n'],
  ])('in a source file %s is still a finding', (_, file, text) => {
    const dir = baseRepo()
    put(dir, file, text())
    expect(findings(dir)).toEqual([{ file, rule: AS }])
  })

  it('a source file that is not text keeps the rule: a NUL byte, UTF-16, and a link whose text is code', () => {
    const nul = baseRepo()
    put(nul, 'src/login.ts', Buffer.concat([Buffer.from(CODE), Buffer.from([0])]))
    expect(findings(nul)).toEqual([{ file: 'src/login.ts', rule: AS }])
    const u16 = baseRepo()
    put(u16, 'src/login.ts', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(CODE, 'utf16le')]))
    expect(findings(u16)).toEqual([{ file: 'src/login.ts', rule: AS }])
    const link = baseRepo()
    symlinkSync('x/api_to' + 'ken=said.value.replace(', join(link, 'login.ts'))
    expect(findings(link)).toEqual([{ file: 'login.ts', rule: AS }])
  })

  it('secretMatchHashes takes a path: a source path drops a code value, no path or another path keeps it', () => {
    const b = Buffer.from(CODE)
    const all = hashes(b)
    expect(all).toHaveLength(1)
    expect(hashes(b, undefined)).toEqual(all)
    expect(hashes(b, 'a.sh')).toEqual(all)
    expect(hashes(b, 'src/a.ts')).toEqual([])
    expect(hashes(b, 'dir.json.d/a.ts'), 'only the file name counts').toEqual([])
    expect(hashes(b, 'src/config.json.ts')).toEqual(all)
    expect(hashes(b, 0 as unknown as string), 'a second argument that is not a string is no path').toEqual(all)
  })

  it('with a source path the hashes are a subset of those with none (so the known set, built with none, covers them)', () => {
    const texts = [CODE, `const a = "${V()}"\nconst to${''}ken = x.y.zzzzzzzzzzzzzzzz\n`, `SE${''}CRET=${V()}\nap${''}i_key = a.b.c(`, `t = \`\nTO${''}KEN=${V()}\n\`\nk = q.w.eeeeeeeeeeeeeeeeeeee(1)\n`]
    for (const t of texts) {
      const none = new Set(hashes(Buffer.from(t)))
      for (const h of hashes(Buffer.from(t), 'src/x.ts')) expect(none.has(h), t).toBe(true)
    }
    const mixed = Buffer.from(`const apiTo${''}ken = "${V()}"\nconst to${''}ken = x.y.zzzzzzzzzzzzzzzz\n`)
    expect(hashes(mixed, 'src/x.ts').length, 'a drop happened, and not of every match').toBe(1)
    expect(hashes(mixed)).toHaveLength(2)
  })

  const TEMPLATES = ['.env.example', 'docker/.env.sample', '.env.template', 'app/.env.dist']
  const BASE_ENV = '# the settings\nPORT=8080\nLOG_LEVEL=info\n'

  it('an env template the base holds, with new comments and short values, passes; CONTROL: as a NEW file it stays by name', () => {
    const dir = baseRepo(Object.fromEntries(TEMPLATES.map((f) => [f, BASE_ENV])))
    for (const f of TEMPLATES) put(dir, f, `${BASE_ENV}# what the door does, in a long comment line of more than sixteen\n# AGENT_DOOR=on\nMODE=dev\n`)
    expect(findings(dir)).toEqual([])
    const ctl = baseRepo()
    for (const f of TEMPLATES) put(ctl, f, BASE_ENV)
    expect(findings(ctl).map((f) => f.rule)).toEqual(TEMPLATES.map(() => 'name: .env.*'))
  })

  it.each([
    ['a new long value, any key', (v: string) => `DB_PASS=${v}\n`],
    ['a quoted one after export', (v: string) => `export SESSION_KEY="${v}"\n`],
    ['a colon form', (v: string) => `APP_KEY: ${v}\n`],
  ])('an env template the base holds with %s is a finding', (_, line) => {
    const dir = baseRepo({ '.env.example': BASE_ENV })
    put(dir, '.env.example', `${BASE_ENV}${line(V())}`)
    expect(findings(dir)).toEqual([{ file: '.env.example', rule: 'content: template value' }])
  })

  it.each([
    ['a short value with a trailing comment', 'PORT=8080  # the port the server listens on\n'],
    ['a quoted value of 14 characters', 'NAME="abcdefghijklmn"\n'],
    ['an unquoted value of 15 characters', 'NAME=abcdefghijklmno\n'],
  ])('an env template the base holds with %s passes', (_, line) => {
    const dir = baseRepo({ '.env.example': BASE_ENV })
    put(dir, '.env.example', `${BASE_ENV}${line}`)
    expect(findings(dir)).toEqual([])
  })

  it('the 16-character edge, any case of the name, line ends of CR only, and a value over many lines', () => {
    const edge = baseRepo({ '.env.example': BASE_ENV })
    put(edge, '.env.example', `${BASE_ENV}NAME=abcdefghijklmnop\n`)
    expect(findings(edge)).toEqual([{ file: '.env.example', rule: 'content: template value' }])
    const upper = baseRepo({ '.ENV.EXAMPLE': BASE_ENV })
    put(upper, '.ENV.EXAMPLE', `${BASE_ENV}DB_PASS=${V()}\n`)
    expect(findings(upper)).toEqual([{ file: '.ENV.EXAMPLE', rule: 'content: template value' }])
    const cr = baseRepo({ '.env.example': BASE_ENV.replaceAll('\n', '\r') })
    put(cr, '.env.example', `${BASE_ENV.replaceAll('\n', '\r')}DB_PASS=${V()}\r`)
    expect(findings(cr)).toEqual([{ file: '.env.example', rule: 'content: template value' }])
    const crLong = `${BASE_ENV}SENTRY_URL=${V()}\n`.replaceAll('\n', '\r')
    const crBase = baseRepo({ '.env.example': crLong })
    put(crBase, '.env.example', `${crLong}# moved\r`)
    expect(findings(crBase), 'a long line of a base copy with CR line ends is the remote one').toEqual([])
    const multi = baseRepo({ '.env.example': BASE_ENV })
    put(multi, '.env.example', `${BASE_ENV}DB_PASS="\n${V()}\n"\n`)
    expect(findings(multi)).toEqual([{ file: '.env.example', rule: 'content: template value' }])
  })

  it('a long line the base copy already has is no finding (it is the remote one)', () => {
    const line = `SENTRY_URL=${V()}\n`
    const dir = baseRepo({ '.env.example': `${BASE_ENV}${line}` })
    put(dir, '.env.example', `${line}${BASE_ENV}# moved\n`)
    expect(findings(dir)).toEqual([])
  })

  it('other env names, a link and bytes that are not text keep the .env.* rule on the base too', () => {
    for (const f of ['.env.local', '.env.example.local', '.env.local.example', '.env.production']) {
      const dir = baseRepo({ [f]: BASE_ENV })
      put(dir, f, `${BASE_ENV}MODE=dev\n`)
      expect(findings(dir), f).toEqual([{ file: f, rule: 'name: .env.*' }])
    }
    const nul = baseRepo({ '.env.example': BASE_ENV })
    put(nul, '.env.example', Buffer.concat([Buffer.from(BASE_ENV), Buffer.from([0])]))
    expect(findings(nul)).toEqual([{ file: '.env.example', rule: 'name: .env.*' }])
    const link = baseRepo({ '.env.example': BASE_ENV })
    unlinkSync(join(link, '.env.example'))
    symlinkSync('a.txt', join(link, '.env.example'))
    expect(findings(link)).toEqual([{ file: '.env.example', rule: 'name: .env.*' }])
  })
})

describe("doc names: the package's matcher export gives the send check's own match hashes", () => {
  const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')
  const sendCheckSees = (b: Buffer) => [...new Set([...matchesOf(b).values()].flatMap((s) => [...s]))].sort()

  it('secretMatchHashes is exported from the entry and returns the hashes matchesOf finds, every pattern and the UTF-16 reading', () => {
    expect(typeof (entry as Record<string, unknown>).secretMatchHashes, 'exported from the package entry').toBe('function')
    const hashes = (entry as unknown as { secretMatchHashes: (b: Buffer) => string[] }).secretMatchHashes
    const gh = GH()
    const npm = NPM()
    const latin = Buffer.from(`const a = '${gh}'\nconst b = '${npm}'\n`, 'latin1')
    expect(hashes(latin)).toEqual(sendCheckSees(latin))
    expect(hashes(latin)).toEqual([sha(gh), sha(npm)].sort())
    const other = GH()
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`t = "${other}"\n`, 'utf16le')])
    expect(hashes(utf16)).toEqual(sendCheckSees(utf16))
    expect(hashes(utf16)).toContain(sha(other))
  })

  // the repeat removal is checked as a whole: matchesOf removes a repeat before the export's own Set
  it('D5: the hashes are sorted, not in pattern order, and a string found twice is there once (repeat removal)', () => {
    const hashes = (entry as unknown as { secretMatchHashes: (b: Buffer) => string[] }).secretMatchHashes
    expect(typeof hashes).toBe('function')
    // fixed made-up values, joined here: the GitHub token's hash sorts AFTER the npm token's
    const gh = ['gh', 'p_', 'Aa1'.repeat(12)].join('')
    const npm = ['np', 'm_', 'Bb2'.repeat(12)].join('')
    const b = Buffer.from(`a = '${gh}'\nb = '${npm}'\nc = '${gh}'\n`)
    const inPatternOrder = [...matchesOf(b).values()].flatMap((x) => [...x])
    expect(inPatternOrder, 'the input is in reverse order by pattern').toEqual([sha(gh), sha(npm)])
    expect(sha(gh) > sha(npm), 'the input is in reverse order by pattern').toBe(true)
    expect(hashes(b)).toEqual([sha(npm), sha(gh)])
  })

  it('CONTROL: bytes with no match give an empty list', () => {
    const hashes = (entry as unknown as { secretMatchHashes: (b: Buffer) => string[] }).secretMatchHashes
    expect(typeof hashes).toBe('function')
    expect(hashes(Buffer.from('nothing to see here\n'))).toEqual([])
  })
})
