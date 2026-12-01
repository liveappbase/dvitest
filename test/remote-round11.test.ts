// Pins REVIEW ROUND 11 of remote runs. Real vitest runs of the basic fixture sent to the fake target
// (test/support/local-transport.mjs; DVT_FAKE_TREE_<NAME> changes the run folder after the copy, as a
// transport's mirror can), unit cells of the tree check and of the module net. Each failure cell has
// its control. Every file a cell puts NEXT TO its tree is in a folder of its own outside the
// repository (`outsideRoot`).
// - A, THE TARGET'S TREE IS THE TREE THAT WAS SENT: before the install, the target checks its copy
//   against the list of what was sent (path, mode and blob id of every sent file): a sent file that
//   is missing (rtest leaves out what a `.rtestignore` names, and deletes it from its mirror) or
//   changed (a mirror that kept an older copy of the same size and time), or a file that was not sent
//   (an ignored file a mirror kept from an earlier run), makes the target NOT READY: the run moves,
//   and after the last target it runs here, with one line naming up to three paths. Only
//   node_modules (at any depth), the history (`.git`) and the run's own folder are not compared.
//   CONTROLS: an unchanged tree goes; a tree that holds only node_modules besides goes; with two
//   targets, the run moves to the one whose tree is right. With `history: false` the same.
// - A, THE TIME OF A STAGED FILE comes from its content, never from the file here: rsync (rtest's
//   sync) skips a file whose size and time are the same, so a changed file of the same size with
//   the same time would keep its old copy in the mirror. CONTROL: the same content, the same time.
// - B, THE CONFIG FILE'S IMPORTS (vite bundles the config, so they are in no module graph) are in
//   the module net: a config that imports a module from outside the tree is RED, naming it.
//   CONTROL: a config import inside the tree is green.
// - C, THE MODULE LIST IS WRITTEN AFTER THE GLOBAL TEARDOWN: a teardown that imports a module from
//   outside the tree is RED, naming it. CONTROL: a teardown import inside the tree is green.
// - D, THE NET'S EXACTNESS: a folder whose name only BEGINS with node_modules, and a folder next to
//   an own folder whose name begins with the own folder's, are outside.
// - E, A LINK CHANGED BETWEEN THE LIST AND THE STAGING (a test seam runs there) keeps the run here.
//   CONTROL: no change, the run goes.
import { execFileSync } from 'node:child_process'
import { chmodSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { moduleProblem } from '../src/remote/modules.js'
import { SENT_FILE, TREE_CHECK } from '../src/remote/script.js'
import { listSend, scanStaged, stageSend, writeSent } from '../src/remote/sendcheck.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'
import { freshRemote, git, outsideRoot, runRemote } from './support/remote.js'

afterAll(cleanupFixtures)

const put = (path: string, body: string) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, body)
}
const commit = (dir: string, msg: string) => {
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', msg)
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
}
const wentAway = (r: { calls: string[]; output: string }, calls = ['probe t1', 'run t1']) => {
  expect(r.calls).toEqual(calls)
  expect(r.output).toMatch(/dvitest: started \S+/)
  expect(r.output).not.toMatch(/this run stays here/)
}
/** The run moved off every target and ran here. */
const stayedHere = (r: { calls: string[]; output: string }, why: RegExp) => {
  expect(r.calls).toEqual(['probe t1', 'run t1'])
  expect(r.output).not.toMatch(/dvitest: started \S+/)
  expect(r.output).toMatch(why)
  expect(r.output).toMatch(/dvitest: this run stays here — no target could start the run/)
}
const tree = (name: string, json: Record<string, unknown>) => ({ [`DVT_FAKE_TREE_${name}`]: JSON.stringify(json) })

describe('round 11, A: the target runs only the tree that was sent', () => {
  const SNAP = '// Vitest Snapshot v1, https://vitest.dev/guide/snapshot.html\n\nexports[`snap 1`] = `"old"`;\n'
  const snapFixture = (spec = {}) => {
    const dir = freshRemote(spec)
    put(join(dir, 'tests', 's.test.mjs'), `import { it, expect } from 'vitest'\nit('snap', () => { expect('new').toMatchSnapshot() })\n`)
    put(join(dir, 'tests', '__snapshots__', 's.test.mjs.snap'), SNAP)
    commit(dir, 'a snapshot')
    return dir
  }
  const DROP_SNAP = tree('T1', { drop: ['tests/__snapshots__/s.test.mjs.snap'] })

  it('a sent snapshot the target left out (as rtest does for a .rtestignore; the missing one would be WRITTEN there, green, red here): the run moves, runs here RED, naming it', async () => {
    const dir = snapFixture()
    const here = await runRemote(dir, { args: ['s.test'], env: { DVITEST_LOCAL: '1' } })
    const away = await runRemote(dir, { args: ['s.test'], env: DROP_SNAP })
    expect(here.code, here.output).toBe(1)
    stayedHere(away, /target "t1" could not start the run \(not ready: its copy of the tree is not the tree that was sent: tests\/__snapshots__\/s\.test\.mjs\.snap \(missing\)/)
    expect(away.code, away.output).toBe(1)
  })

  it('CONTROL: the same tree, nothing left out: the run goes, RED there as here', async () => {
    const dir = snapFixture()
    const away = await runRemote(dir, { args: ['s.test'] })
    wentAway(away)
    expect(away.code, away.output).toBe(1)
  })

  it('the same with `history: false`: the run moves, runs here RED; CONTROL: nothing left out, it goes', async () => {
    const dir = snapFixture({ target: { history: false } })
    const away = await runRemote(dir, { args: ['s.test'], env: DROP_SNAP })
    stayedHere(away, /not ready: its copy of the tree is not the tree that was sent: tests\/__snapshots__\/s\.test\.mjs\.snap \(missing\)/)
    expect(away.code, away.output).toBe(1)
    const ok = await runRemote(dir, { args: ['s.test'] })
    wentAway(ok, ['probe t1', 'run t1', 'probe t1', 'run t1'])
  })

  const GREEN = `import { it, expect } from 'vitest'\nit('q', () => { expect(1).toBe(1) })\n`
  const RED__ = `import { it, expect } from 'vitest'\nit('q', () => { expect(1).toBe(2) })\n`

  it('a changed test the target kept in its OLD copy (same size: a mirror rsync did not update; green there, red here): the run moves, runs here RED, naming it', async () => {
    expect(RED__.length).toBe(GREEN.length)
    const dir = freshRemote()
    put(join(dir, 'tests', 'q.test.mjs'), GREEN)
    commit(dir, 'green')
    put(join(dir, 'tests', 'q.test.mjs'), RED__)
    const here = await runRemote(dir, { args: ['q.test'], env: { DVITEST_LOCAL: '1' } })
    const away = await runRemote(dir, { args: ['q.test'], env: tree('T1', { write: { 'tests/q.test.mjs': GREEN } }) })
    expect(here.code, here.output).toBe(1)
    stayedHere(away, /not ready: its copy of the tree is not the tree that was sent: tests\/q\.test\.mjs \(changed\)/)
    expect(away.code, away.output).toBe(1)
  })

  it('with two targets, the first with the old copy: the run MOVES to the second, and is RED there as here', async () => {
    // a trait this machine lacks sends an auto-routed run to the targets in order, whatever the queue
    const dir = freshRemote({ targets: 2, opts: { route: 'auto', requires: { traits: ['away'] } }, target: { traits: ['away'] } })
    put(join(dir, 'tests', 'q.test.mjs'), GREEN)
    commit(dir, 'green')
    put(join(dir, 'tests', 'q.test.mjs'), RED__)
    const away = await runRemote(dir, { args: ['q.test'], env: { DVITEST_TARGET: '', ...tree('T1', { write: { 'tests/q.test.mjs': GREEN } }) } })
    expect(away.output).toMatch(/target "t1" could not start the run \(not ready: its copy of the tree is not the tree that was sent: tests\/q\.test\.mjs \(changed\)\. [^\n]*\) — trying "t2"/)
    wentAway(away, ['probe t1', 'run t1', 'probe t2', 'run t2'])
    expect(away.code, away.output).toBe(1)
  })

  const IGNORED = `import { it, expect } from 'vitest'\nimport { value } from '../ignored/gen.mjs'\nit('the generated module', () => { expect(value).toBe('old') })\n`

  it('an IGNORED generated module the target kept from an earlier run, which a test imports (green there, red here): the run moves, runs here RED, naming it', async () => {
    const dir = freshRemote()
    put(join(dir, 'tests', 'gen.test.mjs'), IGNORED)
    commit(dir, 'imports a generated module')
    // here the generated module is new (and ignored: never sent)
    put(join(dir, 'ignored', 'gen.mjs'), `export const value = 'new'\n`)
    const here = await runRemote(dir, { args: ['gen.test'], env: { DVITEST_LOCAL: '1' } })
    const away = await runRemote(dir, { args: ['gen.test'], env: tree('T1', { write: { 'ignored/gen.mjs': `export const value = 'old'\n` } }) })
    expect(here.code, here.output).toBe(1)
    stayedHere(away, /not ready: its copy of the tree is not the tree that was sent: ignored\/gen\.mjs \(not sent\)/)
    expect(away.code, away.output).toBe(1)
  })

  it('CONTROL: a target tree that holds only node_modules besides what was sent (at the top and deeper): the run goes, green', async () => {
    const dir = freshRemote()
    put(join(dir, 'tests', 'q.test.mjs'), GREEN)
    commit(dir, 'green')
    const away = await runRemote(dir, { args: ['q.test'], env: tree('T1', { write: { 'node_modules/dep/index.mjs': 'export {}\n', 'tests/node_modules/x/y.mjs': 'export {}\n' } }) })
    wentAway(away)
    expect(away.code, away.output).toBe(0)
  })
})

describe('round 11, A: the tree check, on a tree', () => {
  /** A tree with two files and a link, and the list of what was sent. */
  const sent = (format: 'sha1' | 'sha256' = 'sha1') => {
    const top = tempDir()
    put(join(top, 'a.txt'), 'alpha\n')
    put(join(top, 'd', 'b.sh'), '#!/bin/sh\n')
    chmodSync(join(top, 'd', 'b.sh'), 0o755)
    symlinkSync('a.txt', join(top, 'l'))
    const id = (bytes: Buffer) => {
      const h = execFileSync('node', ['-e', `const c=require('crypto');process.stdout.write(c.createHash('${format}').update(Buffer.concat([Buffer.from('blob '+${bytes.length}+'\\0'),Buffer.from('${bytes.toString('hex')}','hex')])).digest('hex'))`], { encoding: 'utf8' })
      return h
    }
    put(join(top, SENT_FILE), JSON.stringify({ format, files: [['a.txt', '100644', id(Buffer.from('alpha\n'))], ['d/b.sh', '100755', id(Buffer.from('#!/bin/sh\n'))], ['l', '120000', id(Buffer.from('a.txt'))]] }))
    return top
  }
  const check = (top: string) => {
    try {
      execFileSync('node', ['-e', TREE_CHECK, top], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      return { code: 0, err: '' }
    } catch (e) {
      const x = e as { status: number; stderr: string }
      return { code: x.status, err: x.stderr }
    }
  }

  it('CONTROL: the tree as sent, with .git, the run folder and node_modules (at any depth) besides: it passes', () => {
    const top = sent()
    put(join(top, '.git', 'HEAD'), 'x\n')
    put(join(top, '.dvitest-run', 'blob', 'x'), 'x\n')
    put(join(top, 'node_modules', 'p', 'i.js'), 'x\n')
    put(join(top, 'd', 'node_modules', 'q', 'i.js'), 'x\n')
    expect(check(top)).toEqual({ code: 0, err: '' })
    expect(check(sent('sha256'))).toEqual({ code: 0, err: '' })
  })

  it('a missing file, a changed file of the same size, a lost exec bit, a link turned file, a file not sent: not ready (125), three named and the count of the rest', () => {
    const top = sent()
    const r0 = check(top)
    expect(r0.code).toBe(0)
    writeFileSync(join(top, 'a.txt'), 'alphA\n')
    expect(check(top).err).toMatch(/^dvitest: target not ready: its copy of the tree is not the tree that was sent: a\.txt \(changed\)\. /)
    chmodSync(join(top, 'd', 'b.sh'), 0o644)
    put(join(top, 'deep', 'x.mjs'), 'x\n')
    put(join(top, '.env.test'), 'x\n')
    const r = check(top)
    expect(r.code).toBe(125)
    expect(r.err).toMatch(/: a\.txt \(changed\), d\/b\.sh \(changed\), \.env\.test \(not sent\) and 1 more\. /)
  })

  it('a sent file missing, and a link where a file was sent: not ready', () => {
    const top = sent()
    execFileSync('mv', [join(top, 'a.txt'), join(top, 'a2.txt')])
    expect(check(top).err).toMatch(/a\.txt \(missing\), a2\.txt \(not sent\)/)
    const top2 = sent()
    execFileSync('mv', [join(top2, 'l'), join(top2, 'l.old')])
    put(join(top2, 'l'), 'a.txt')
    expect(check(top2).err).toMatch(/: l \(changed\), l\.old \(not sent\)/)
  })

  it('a file of the same name as a node_modules folder is still checked; a node_modules link is not compared', () => {
    const top = sent()
    symlinkSync('/nowhere', join(top, 'node_modules'))
    expect(check(top).code).toBe(0)
    const top2 = sent()
    put(join(top2, 'd', 'node_modulesX', 'i.js'), 'x\n')
    expect(check(top2).err).toMatch(/d\/node_modulesX\/i\.js \(not sent\)/)
  })

  it('no list: not ready, and the line says the tree could not be checked', () => {
    const top = tempDir()
    const r = check(top)
    expect(r.code).toBe(125)
    expect(r.err).toMatch(/^dvitest: target not ready: the tree could not be checked/)
  })
})

describe('round 11, A: the time of a staged file is its content’s', () => {
  it('a changed file of the same size with the same time here gets ANOTHER time in the stage; CONTROL: the same content gets the same time', () => {
    const top = freshRemote()
    const f = join(top, 'tests', 'q.test.mjs')
    const stageOf = () => {
      const list = listSend(top, git(top, 'rev-parse', 'HEAD').trim())
      const dir = tempDir()
      const files = stageSend(list, dir)
      const set = scanStaged({ ...list, files, dir }, join(top, 'target-cache'))
      writeSent(dir, set.sent)
      return { dir, set }
    }
    put(f, 'export const a = 1\n')
    const t = new Date('2020-01-01T00:00:00Z')
    utimesSync(f, t, t)
    const one = stageOf()
    const two = stageOf()
    put(f, 'export const a = 2\n')
    utimesSync(f, t, t)
    const three = stageOf()
    const m = (s: { dir: string }) => statSync(join(s.dir, 'tests', 'q.test.mjs')).mtimeMs
    expect(m(one)).toBe(m(two))
    expect(m(three)).not.toBe(m(one))
    // the list of what was sent is in the stage, and is not a sent file of the tree
    expect(lstatSync(join(one.dir, SENT_FILE)).isFile()).toBe(true)
    expect(one.set.files).not.toContain(SENT_FILE)
  })
})

describe('round 11, B and C: the module net sees the config file and the global teardown', () => {
  /** A file next to the tree here, and an OLDER copy next to the target's run folder. */
  const outsideBoth = (dir: string, file: string, here: string, there: string) => {
    const name = `shared-${Math.random().toString(16).slice(2, 10)}`
    put(join(dirname(dir), name, file), here)
    put(join(dir, 'target-root', name, file), there)
    return name
  }
  const FLAG = `import { it, expect } from 'vitest'\nit('flag is old', () => { expect(process.env.FLAG).toBe('old') })\n`

  it('B: the config imports base.mjs, which imports ../shared-x/cfg.mjs (older on the target; green there, red here): the run is RED, naming it', async () => {
    const dir = freshRemote({}, outsideRoot())
    const name = outsideBoth(dir, 'cfg.mjs', `export const FLAG = 'new'\n`, `export const FLAG = 'old'\n`)
    writeFileSync(join(dir, 'base.mjs'), `import { FLAG } from '../${name}/cfg.mjs'\nexport const base = { include: ['tests/**/*.test.mjs'], globalSetup: ['./global-setup.mjs'], setupFiles: ['./setup-file.mjs'], env: { FLAG } }\n`)
    put(join(dir, 'tests', 'f.test.mjs'), FLAG)
    commit(dir, 'a config import out of the tree')
    const here = await runRemote(dir, { args: ['f.test'], env: { DVITEST_LOCAL: '1' } })
    const away = await runRemote(dir, { args: ['f.test'] })
    expect(here.code, here.output).toBe(1)
    expect(away.calls).toEqual(['probe t1', 'run t1'])
    expect(away.code, away.output).toBe(1)
    expect(away.output).toMatch(new RegExp(`the run loaded a module from outside the tree on the target: \\.\\./${name}/cfg\\.mjs\\b`))
  })

  it('B CONTROL: the config imports a module inside the tree: the run goes, green', async () => {
    const dir = freshRemote({}, outsideRoot())
    put(join(dir, 'cfg', 'flag.mjs'), `export const FLAG = 'old'\n`)
    writeFileSync(join(dir, 'base.mjs'), `import { FLAG } from './cfg/flag.mjs'\nexport const base = { include: ['tests/**/*.test.mjs'], globalSetup: ['./global-setup.mjs'], setupFiles: ['./setup-file.mjs'], env: { FLAG } }\n`)
    put(join(dir, 'tests', 'f.test.mjs'), FLAG)
    commit(dir, 'a config import inside')
    const away = await runRemote(dir, { args: ['f.test'] })
    wentAway(away)
    expect(away.code, away.output).toBe(0)
  })

  const teardown = (where: string) =>
    `const where = new URL(${JSON.stringify(where)}, import.meta.url).href\nexport default function () { return async () => { const m = await import(/* @vite-ignore */ where); m.check() } }\n`

  it('C: a global TEARDOWN imports ../shared-x/check.mjs (fails here, passes on the target): the run is RED, naming it', async () => {
    const dir = freshRemote({}, outsideRoot())
    const name = outsideBoth(dir, 'check.mjs', `export function check() { throw new Error('the new check fails') }\n`, `export function check() {}\n`)
    put(join(dir, 'gs2.mjs'), teardown(`../${name}/check.mjs`))
    writeFileSync(join(dir, 'base.mjs'), `export const base = { include: ['tests/**/*.test.mjs'], globalSetup: ['./global-setup.mjs', './gs2.mjs'], setupFiles: ['./setup-file.mjs'] }\n`)
    put(join(dir, 'tests', 'g.test.mjs'), `import { it } from 'vitest'\nit('green', () => {})\n`)
    commit(dir, 'a teardown import out of the tree')
    const here = await runRemote(dir, { args: ['g.test'], env: { DVITEST_LOCAL: '1' } })
    const away = await runRemote(dir, { args: ['g.test'] })
    expect(here.code, here.output).toBe(1)
    expect(away.calls).toEqual(['probe t1', 'run t1'])
    expect(away.code, away.output).toBe(1)
    expect(away.output).toMatch(new RegExp(`the run loaded a module from outside the tree on the target: \\.\\./${name}/check\\.mjs\\b`))
  })

  it('C CONTROL: a global teardown imports a module inside the tree: the run goes, green', async () => {
    const dir = freshRemote({}, outsideRoot())
    put(join(dir, 'lib', 'check.mjs'), `export function check() {}\n`)
    put(join(dir, 'gs2.mjs'), teardown('./lib/check.mjs'))
    writeFileSync(join(dir, 'base.mjs'), `export const base = { include: ['tests/**/*.test.mjs'], globalSetup: ['./global-setup.mjs', './gs2.mjs'], setupFiles: ['./setup-file.mjs'] }\n`)
    put(join(dir, 'tests', 'g.test.mjs'), `import { it } from 'vitest'\nit('green', () => {})\n`)
    commit(dir, 'a teardown import inside')
    const away = await runRemote(dir, { args: ['g.test'] })
    wentAway(away)
    expect(away.code, away.output).toBe(0)
  })
})

describe('round 11, D: the net is exact about node_modules and its own folders', () => {
  const top = '/w/runs/r1'
  it('a folder whose name only begins with node_modules is outside: named', () => {
    expect(moduleProblem(top, { modules: ['/w/shared/node_modules_x/a.mjs'], own: [] })).toMatch(/outside the tree on the target: \.\.\/\.\.\/shared\/node_modules_x\/a\.mjs\./)
  })
  it('a folder next to an own folder, whose name begins with it, is outside: named', () => {
    expect(moduleProblem(top, { modules: ['/opt/dvitest/dist/src-x/a.mjs'], own: ['/opt/dvitest/dist/src'] })).toMatch(/outside the tree on the target: \.\.\/\.\.\/\.\.\/opt\/dvitest\/dist\/src-x\/a\.mjs\./)
  })
  it('CONTROL: a node_modules folder and a file in the own folder: nothing', () => {
    expect(moduleProblem(top, { modules: ['/w/shared/node_modules/a.mjs', '/opt/dvitest/dist/src/a.mjs'], own: ['/opt/dvitest/dist/src'] })).toBeNull()
  })
})

describe('round 11, E: a link changed between the list and the staging', () => {
  /** A sent link `lib/h.mjs -> ../a.mjs`; the config sets the seam that runs between the list and
   *  the staging (`change`: it points the link at ../b.mjs there). */
  const fixture = (change: boolean) => {
    const dir = freshRemote()
    put(join(dir, 'a.mjs'), `export const value = 'a'\n`)
    put(join(dir, 'b.mjs'), `export const value = 'b'\n`)
    mkdirSync(join(dir, 'lib'))
    symlinkSync('../a.mjs', join(dir, 'lib', 'h.mjs'))
    put(join(dir, 'tests', 'l.test.mjs'), `import { it, expect } from 'vitest'\nimport { value } from '../lib/h.mjs'\nit('the link', () => { expect(value).toBe('a') })\n`)
    const link = JSON.stringify(join(dir, 'lib', 'h.mjs'))
    const seam = `import { symlinkSync, unlinkSync } from 'node:fs'\nglobalThis[Symbol.for('dvitest.test.afterList')] = () => { ${change ? `unlinkSync(${link}); symlinkSync('../b.mjs', ${link})` : ''} }\n`
    writeFileSync(join(dir, 'vitest.config.mjs'), `import './seam-after-list.mjs'\n${readFileSync(join(dir, 'vitest.config.mjs'), 'utf8')}`)
    put(join(dir, 'seam-after-list.mjs'), seam)
    commit(dir, 'a sent link')
    return dir
  }

  it('the link points elsewhere when it is staged: the run stays here, naming it', async () => {
    const away = await runRemote(fixture(true), { args: ['l.test'] })
    expect(away.calls).toEqual([])
    expect(away.output).toMatch(/this run stays here, not on target "t1" — a link changed while the run was being staged: lib\/h\.mjs\. Run again\./)
  })

  it('CONTROL: the seam changes nothing: the run goes, green', async () => {
    const away = await runRemote(fixture(false), { args: ['l.test'] })
    wentAway(away)
    expect(away.code, away.output).toBe(0)
  })
})

describe('round 11, A: a sent file in the run’s own folder', () => {
  it('a tracked `.dvitest-run/x.txt` (the folder the tree check does not compare, and the run writes in): the run stays here, naming it', async () => {
    const dir = freshRemote()
    put(join(dir, '.dvitest-run', 'x.txt'), 'x\n')
    commit(dir, 'a file in the run folder')
    const away = await runRemote(dir, { args: ['b.test'] })
    expect(away.calls).toEqual([])
    expect(away.output).toMatch(/this run stays here, not on target "t1" — a sent file is in `\.dvitest-run\/`, the folder the run uses on the target: \.dvitest-run\/x\.txt\. Move it, or run here\./)
  })
})
