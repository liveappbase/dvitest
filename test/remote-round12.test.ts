// Pins REVIEW ROUND 12 of remote runs: CODE FROM OUTSIDE THE TREE that the shape can see before
// anything is sent, and the result of THIS run only. Real vitest runs of the basic fixture sent to the
// fake target (test/support/local-transport.mjs), and unit cells. Each failure cell has its control.
// - A, THE CONFIG FILES: every config file vitest resolved (the root's, each project's, an inline
//   project's `extends` file, a container's) must be inside the tree AND sent; otherwise the run stays
//   here, before any transport call, with one line naming it. vite 8's native config loader leaves the
//   config file itself out of `configFileDependencies`, so the module net after the run cannot be the
//   wall: `--config ../shared-x/vitest.config.mjs` with `--configLoader native` and with the bundle
//   loader, and an inline project `extends: '../shared-x/base.mjs'`, stay here. CONTROL: an in-tree
//   config with `--configLoader native` goes, green. The net lists each server's config file too.
// - B, A LINKED PACKAGE: a `node_modules/<pkg>` or `node_modules/@scope/<pkg>` entry in the tree (at
//   the top, or in a folder that holds a sent file) that is a link whose REAL path is outside the top
//   and has no `node_modules` part (a `file:` or `link:` dependency) keeps the run here, naming it:
//   vite externalizes every bare import, so the module net never sees it. A config that imports it and
//   a test that imports it both stay here. CONTROLS: a workspace package linked inside the tree, a
//   pnpm `.pnpm/` store link, and a link whose real path is in a node_modules folder outside the tree
//   go; dvitest's own folder is not named.
// - C, THE RESULT OF THIS RUN: the module list carries the run id, and the report is named after it;
//   a list or a report from another run (a reused run folder) is not this run's: RED / no report.
//   CONTROL: this run's own list and report are used.
// - D, THE TREE CHECK: a sent FILE named `node_modules` that changed is named; a TRACKED file under
//   node_modules is still compared; a nested `sub/.git/x` or `sub/.dvitest-run/x` that was not sent is
//   named (only the top's are skipped). CONTROL: the top's `.git` and `.dvitest-run` are skipped.
// - E, THE LIST OF WHAT WAS SENT travels in `.dvitest-run/`: on rtest, a repository whose ignore rules
//   match it is not ready (rtest would leave the list out), and rtest is not called: it fails closed.
//   CONTROL: ignore rules that do not match it: rtest is called.
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { listModules, parseModules } from '../src/remote/modules.js'
import { readResult } from '../src/remote/result.js'
import { SENT_FILE, TREE_CHECK } from '../src/remote/script.js'
import { listSend, stageSend, writeSent } from '../src/remote/sendcheck.js'
import { linkedPackages, supportedShape, type ShapeFacts } from '../src/remote/shape.js'
import type { TransportRun } from '../src/remote/types.js'
import { fakeRtest, fakeSsh, withFakeEnv } from './support/fake-tools.js'
import { cleanupFixtures, commandFor, fixtureEnv, REPO, tempDir } from './support/fixture.js'
import { freshRemote, git, outsideRoot, remoteEnv, runRemote } from './support/remote.js'
import { BLOB, NO_MODULES, RUN, tarOf } from './support/tar.js'

afterAll(cleanupFixtures)

const VERSION = JSON.parse(readFileSync(join(REPO, 'node_modules', 'vitest', 'package.json'), 'utf8')).version as string
const put = (path: string, body: string) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, body)
}
const link = (top: string, rel: string, text: string) => {
  mkdirSync(dirname(join(top, rel)), { recursive: true })
  symlinkSync(text, join(top, rel))
}
const commit = (dir: string, msg: string) => {
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', msg)
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
}
const id = () => Math.random().toString(16).slice(2, 10)
const wentAway = (r: { calls: string[]; output: string }) => {
  expect(r.calls).toEqual(['probe t1', 'run t1'])
  expect(r.output).toMatch(/dvitest: started \S+/)
  expect(r.output).not.toMatch(/this run stays here/)
}
/** The run stayed here before any transport call, with the line `why`. */
const keptHere = (r: { calls: string[]; output: string }, why: RegExp) => {
  expect(r.calls, r.output).toEqual([])
  expect(r.output).toMatch(why)
}
const FLAG = `import { it, expect } from 'vitest'\nit('flag is old', () => { expect(process.env.FLAG).toBe('old') })\n`
const BASE = (env: string) => `{ include: ['tests/**/*.test.mjs'], globalSetup: ['./global-setup.mjs'], setupFiles: ['./setup-file.mjs']${env} }`

/** A run of the fixture at `dir` with the config `cfg` as given on the command line (relative to the
 *  tree, or absolute) and more arguments. */
const runWith = (dir: string, cfg: string, args: string[], env: Record<string, string> = {}) =>
  new Promise<{ code: number | null; calls: string[]; output: string }>((res) => {
    const c = spawn(process.execPath, [commandFor('vitest'), 'run', '--root', dir, '--config', cfg, ...args], { cwd: dir, env: fixtureEnv(dir, remoteEnv(dir, env)), stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    c.stdout!.on('data', (d) => (output += d))
    c.stderr!.on('data', (d) => (output += d))
    c.on('close', (code) => {
      const f = join(dir, 'out.transport')
      res({ code, calls: existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean) : [], output })
    })
  })

describe('round 12, A: every config file vitest resolved is inside the tree and sent', () => {
  /** The fixture's config, its imports made out-of-tree-safe, at `../shared-x/vitest.config.mjs`
   *  with FLAG 'new' here and 'old' next to the tree on the target. */
  const outOfTree = () => {
    const dir = freshRemote({}, outsideRoot())
    const outer = dirname(dir)
    // the moved config imports the harness as a package: from the folder above the tree
    symlinkSync(join(dir, 'node_modules', 'dvt-harness'), join(outer, 'node_modules', 'dvt-harness'))
    const cfg = readFileSync(join(dir, 'vitest.config.mjs'), 'utf8')
    const name = `shared-${id()}`
    const make = (flag: string) => cfg.replace(`import { base } from './base.mjs'\n`, `const base = ${BASE(`, env: { FLAG: '${flag}' }`)}\n`)
    put(join(outer, name, 'vitest.config.mjs'), make('new'))
    put(join(dir, 'target-beside', name, 'vitest.config.mjs'), make('old'))
    put(join(dir, 'tests', 'f.test.mjs'), FLAG)
    commit(dir, 'a config out of the tree')
    return { dir, cfg: `../${name}/vitest.config.mjs` }
  }

  for (const loader of [['--configLoader', 'native'], []]) {
    const tag = loader.length > 0 ? 'native' : 'bundle'
    it(`--config ../shared-x/vitest.config.mjs, the ${tag} loader (older on the target; green there, red here): the run stays here, naming it`, async () => {
      const { dir, cfg } = outOfTree()
      const here = await runWith(dir, cfg, ['f.test', ...loader], { DVITEST_LOCAL: '1' })
      expect(here.code, here.output).toBe(1)
      const away = await runWith(dir, cfg, ['f.test', ...loader])
      keptHere(away, new RegExp(`this run stays here — a config file this run loaded is not sent \\(it is outside the git work tree, git ignores it, or a link on its path is not sent or breaks the link rule\\)[^\\n]*: ${cfg.replace(/[.]/g, '\\.')}\\. `))
      expect(away.code, away.output).toBe(1)
    })
  }

  // dvitest's plugin is in the project that inherits the config; the other extends a file out of the tree
  it("an inline project `extends: '../shared-x/base.mjs'` (older on the target): the run stays here, naming it", async () => {
    const dir = freshRemote({}, outsideRoot())
    const name = `shared-${id()}`
    const ext = (flag: string) => `export default { test: { env: { FLAG: '${flag}' } } }\n`
    put(join(dirname(dir), name, 'base.mjs'), ext('new'))
    put(join(dir, 'target-beside', name, 'base.mjs'), ext('old'))
    const cfg = readFileSync(join(dir, 'vitest.config.mjs'), 'utf8')
    writeFileSync(join(dir, 'vitest.config.mjs'), cfg.replace('test: { ...base },', `test: { ...base, projects: [{ test: { name: 'main', include: ['tests/b.test.mjs'] } }, { extends: '../${name}/base.mjs', test: { name: 'p', include: ['tests/f.test.mjs'] } }] },`))
    put(join(dir, 'tests', 'f.test.mjs'), FLAG)
    commit(dir, 'an inline project extends a file out of the tree')
    const here = await runRemote(dir, { args: ['f.test'], env: { DVITEST_LOCAL: '1' } })
    expect(here.code, here.output).toBe(1)
    const away = await runRemote(dir, { args: ['f.test'] })
    keptHere(away, new RegExp(`this run stays here — a config file this run loaded is not sent[^\\n]*: \\.\\./${name}/base\\.mjs\\. `))
  })

  it('CONTROL: the config in the tree, with --configLoader native: the run goes, green', async () => {
    const dir = freshRemote({}, outsideRoot())
    put(join(dir, 'tests', 'f.test.mjs'), `import { it } from 'vitest'\nit('green', () => {})\n`)
    commit(dir, 'a test')
    const away = await runWith(dir, join(dir, 'vitest.config.mjs'), ['f.test', '--configLoader', 'native'])
    wentAway(away)
    expect(away.code, away.output).toBe(0)
  })

  it('the module net lists each server’s config file (the native loader leaves it out of configFileDependencies)', () => {
    const top = tempDir()
    put(join(top, 'a.config.mjs'), '')
    put(join(top, 'b.config.mjs'), '')
    const list = listModules({ vite: { config: { configFile: join(top, 'a.config.mjs'), configFileDependencies: [] } }, projects: [{ vite: { config: { configFile: join(top, 'b.config.mjs') } } }], config: { root: top } })
    expect(list.modules).toEqual([join(top, 'a.config.mjs'), join(top, 'b.config.mjs')])
  })
})

describe('round 12, A: the config item of the shape', () => {
  const facts = (configs: string[], sent = ['vitest.config.mjs', 'tests/a.test.mjs']): ShapeFacts => ({
    history: null,
    nested: [],
    filters: [],
    top: '/w/top',
    specs: [],
    sent,
    links: new Map(),
    configs,
    packages: [],
    declared: [],
    code: [],
    unlocked: [],
    ownAllowOnly: [],
    ssh: [],
    selection: null,
    folders: { content: [], queue: null },
  })
  it('a config file outside the tree, and one in the tree that is not sent: stays here, naming both from the top; no absolute path in the journal', () => {
    const f = supportedShape(facts(['/w/top/vitest.config.mjs', '/w/shared/x.config.mjs', '/w/top/local.config.mjs']))
    expect(f?.item).toBe('config')
    expect(f?.line).toMatch(/: \.\.\/shared\/x\.config\.mjs, local\.config\.mjs\. Move it into the repository and track it, or run here\.$/)
    expect(f?.journal).not.toMatch(/\//)
  })
  it('CONTROL: every config file sent: nothing', () => {
    expect(supportedShape(facts(['/w/top/vitest.config.mjs']))).toBeNull()
  })
})

describe('round 12, B: a linked package whose real path is outside the tree', () => {
  /** A package `shared-cfg` exporting FLAG: 'new' next to the tree, 'old' next to the tree on the target. */
  const sharedPkg = (dir: string) => {
    const pkg = (flag: string) => ({ 'package.json': JSON.stringify({ name: 'shared-cfg', type: 'module', main: 'index.mjs' }), 'index.mjs': `export const FLAG = '${flag}'\n` })
    for (const [f, b] of Object.entries(pkg('new'))) put(join(dirname(dir), 'shared-lk', f), b)
    for (const [f, b] of Object.entries(pkg('old'))) put(join(dir, 'target-beside', 'shared-lk', f), b)
    link(dir, 'node_modules/shared-cfg', '../../shared-lk')
  }
  const INSTALL = { opts: { install: 'mkdir -p node_modules && ln -sfn ../../shared-lk node_modules/shared-cfg' } }

  it('the CONFIG imports it (externalized by vite: the net never sees it; older on the target): the run stays here, naming the package', async () => {
    const dir = freshRemote(INSTALL, outsideRoot())
    sharedPkg(dir)
    writeFileSync(join(dir, 'base.mjs'), `import { FLAG } from 'shared-cfg'\nexport const base = ${BASE(', env: { FLAG }')}\n`)
    put(join(dir, 'tests', 'f.test.mjs'), FLAG)
    commit(dir, 'a config imports a linked package')
    const here = await runRemote(dir, { args: ['f.test'], env: { DVITEST_LOCAL: '1' } })
    expect(here.code, here.output).toBe(1)
    const away = await runRemote(dir, { args: ['f.test'] })
    keptHere(away, /this run stays here — a package in node_modules is a link to a folder outside the tree[^\n]*: node_modules\/shared-cfg\. /)
    expect(away.code, away.output).toBe(1)
  })

  it('a TEST imports it: the run stays here before anything is sent, naming the package', async () => {
    const dir = freshRemote(INSTALL, outsideRoot())
    sharedPkg(dir)
    put(join(dir, 'tests', 'f.test.mjs'), `import { it, expect } from 'vitest'\nimport { FLAG } from 'shared-cfg'\nit('flag is old', () => { expect(FLAG).toBe('old') })\n`)
    commit(dir, 'a test imports a linked package')
    const away = await runRemote(dir, { args: ['f.test'] })
    keptHere(away, /this run stays here — a package in node_modules is a link to a folder outside the tree[^\n]*: node_modules\/shared-cfg\. /)
  })

  it('CONTROL: the same package linked to a folder INSIDE the tree (a workspace package, `node_modules/wpkg -> ../packages/wpkg`): the run goes, green', async () => {
    const dir = freshRemote({ opts: { install: 'mkdir -p node_modules && ln -sfn ../packages/wpkg node_modules/wpkg' } }, outsideRoot())
    put(join(dir, 'packages', 'wpkg', 'package.json'), JSON.stringify({ name: 'wpkg', type: 'module', main: 'index.mjs' }))
    put(join(dir, 'packages', 'wpkg', 'index.mjs'), `export const FLAG = 'old'\n`)
    link(dir, 'node_modules/wpkg', '../packages/wpkg')
    put(join(dir, 'tests', 'f.test.mjs'), `import { it, expect } from 'vitest'\nimport { FLAG } from 'wpkg'\nit('flag is old', () => { expect(FLAG).toBe('old') })\n`)
    commit(dir, 'a workspace package')
    const away = await runRemote(dir, { args: ['f.test'] })
    wentAway(away)
    expect(away.code, away.output).toBe(0)
  })

  it('CONTROL: a pnpm store link (`node_modules/pk -> .pnpm/pk@1.0.0/node_modules/pk`): the run goes, green', async () => {
    const dir = freshRemote({}, outsideRoot())
    put(join(dir, 'node_modules', '.pnpm', 'pk@1.0.0', 'node_modules', 'pk', 'package.json'), JSON.stringify({ name: 'pk', type: 'module', main: 'index.mjs' }))
    put(join(dir, 'node_modules', '.pnpm', 'pk@1.0.0', 'node_modules', 'pk', 'index.mjs'), `export const FLAG = 'old'\n`)
    link(dir, 'node_modules/pk', '.pnpm/pk@1.0.0/node_modules/pk')
    put(join(dir, 'tests', 'f.test.mjs'), `import { it, expect } from 'vitest'\nimport { FLAG } from 'pk'\nit('flag is old', () => { expect(FLAG).toBe('old') })\n`)
    commit(dir, 'a pnpm store link')
    const away = await runRemote(dir, { args: ['f.test'] })
    wentAway(away)
    expect(away.code, away.output).toBe(0)
  })
})

describe('round 12, B: finding the linked packages', () => {
  /** A tree in a folder of its own, with a sent file at the top and in packages/a, and a folder
   *  `outer/shared` next to it. */
  const tree = () => {
    const outer = tempDir()
    const top = join(outer, 'top')
    put(join(top, 'a.mjs'), '')
    put(join(top, 'packages', 'a', 'a.mjs'), '')
    put(join(outer, 'shared', 'index.mjs'), '')
    put(join(outer, 'store', 'node_modules', 'dep', 'index.mjs'), '')
    return { outer, top, sent: ['a.mjs', 'packages/a/a.mjs'] }
  }
  it('a plain, a scoped and a nested link out of the tree with no node_modules part: each named from the top', () => {
    const { top, sent } = tree()
    link(top, 'node_modules/plain', '../../shared')
    link(top, 'node_modules/@sc/pkg', '../../../shared')
    link(top, 'packages/a/node_modules/deep', '../../../../shared')
    expect(linkedPackages(top, sent, [])).toEqual(['node_modules/@sc/pkg', 'node_modules/plain', 'packages/a/node_modules/deep'])
  })
  it('a link of a whole scope folder out of the tree: named', () => {
    const { outer, top, sent } = tree()
    put(join(outer, 'scope', 'p', 'index.mjs'), '')
    link(top, 'node_modules/@sc', '../../scope')
    expect(linkedPackages(top, sent, [])).toEqual(['node_modules/@sc'])
  })
  it('CONTROL: a link inside the tree, a pnpm store link, a link out of the tree into a node_modules folder, a plain folder, a dangling link, and a link into an own folder: none named', () => {
    const { outer, top, sent } = tree()
    put(join(top, 'packages', 'w', 'index.mjs'), '')
    link(top, 'node_modules/w', '../packages/w')
    put(join(top, 'node_modules', '.pnpm', 'pk@1.0.0', 'node_modules', 'pk', 'index.mjs'), '')
    link(top, 'node_modules/pk', '.pnpm/pk@1.0.0/node_modules/pk')
    link(top, 'node_modules/dep', '../../store/node_modules/dep')
    put(join(top, 'node_modules', 'real', 'index.mjs'), '')
    link(top, 'node_modules/gone', '../../nowhere')
    link(top, 'node_modules/dvitest', '../../shared')
    expect(linkedPackages(top, sent, [join(outer, 'shared')])).toEqual([])
  })
  it('the item names them; CONTROL: none, nothing', () => {
    const base: ShapeFacts = { history: null, nested: [], filters: [], top: '/w/top', specs: [], sent: [], links: new Map(), configs: [], packages: [], declared: [], code: [], unlocked: [], ownAllowOnly: [], ssh: [], selection: null, folders: { content: [], queue: null } }
    const f = supportedShape({ ...base, packages: ['node_modules/shared-cfg'] })
    expect(f?.item).toBe('packages')
    expect(f?.line).toMatch(/: node_modules\/shared-cfg\. Move the package into the repository, or run here\.$/)
    expect(supportedShape(base)).toBeNull()
  })
})

describe('round 12, C: the result of THIS run', () => {
  it('a module list from another run (a reused run folder, this run wrote none): RED; CONTROL: this run’s list is used', () => {
    const other = readResult(tarOf({ [BLOB]: blob(), rc: '0\n', top: '/target/top', modules: '{"run":"r0","modules":[],"own":[]}' }), tempDir(), VERSION, '/local/top', RUN)
    expect(other).toMatchObject({ ok: false, why: expect.stringMatching(/the module list is from another run/) })
    const none = readResult(tarOf({ [BLOB]: blob(), rc: '0\n', top: '/target/top', modules: '{"modules":[],"own":[]}' }), tempDir(), VERSION, '/local/top', RUN)
    expect(none).toMatchObject({ ok: false, why: expect.stringMatching(/the module list is from another run/) })
    expect(readResult(tarOf({ [BLOB]: blob(), rc: '0\n', top: '/target/top', modules: NO_MODULES }), tempDir(), VERSION, '/local/top', RUN)).toMatchObject({ ok: true })
  })
  it('a report from another run only (its name is another run id): no report; CONTROL: this run’s report is used', () => {
    expect(readResult(tarOf({ 'blob/r0.json': blob(), rc: '0\n', top: '/target/top', modules: NO_MODULES }), tempDir(), VERSION, '/local/top', RUN)).toMatchObject({ ok: false, why: 'no test report came back' })
    expect(readResult(tarOf({ 'blob/blob.json': blob(), rc: '0\n', top: '/target/top', modules: NO_MODULES }), tempDir(), VERSION, '/local/top', RUN)).toMatchObject({ ok: false, why: 'no test report came back' })
  })
  it('the list a target writes carries its run id', () => {
    const saved = process.env.DVITEST_RUN
    process.env.DVITEST_RUN = 'r7'
    try {
      expect(parseModules(JSON.stringify(listModules({ config: { root: tempDir() } })))?.run).toBe('r7')
    } finally {
      if (saved === undefined) delete process.env.DVITEST_RUN
      else process.env.DVITEST_RUN = saved
    }
  })

  it('a whole run: a clean list from another run placed in the run folder, and this run writes none: RED, never green; CONTROL: this run writes its own: green', async () => {
    const fixture = (stopList: boolean) => {
      const dir = freshRemote()
      if (stopList) {
        // on the target only: this run writes no module list (the plugin reads the name at its start)
        put(join(dir, 'no-list.mjs'), `if (process.env.DVITEST_ROLE === 'target') delete process.env.DVITEST_MODULES\n`)
        writeFileSync(join(dir, 'vitest.config.mjs'), `import './no-list.mjs'\n${readFileSync(join(dir, 'vitest.config.mjs'), 'utf8')}`)
        commit(dir, 'no module list on the target')
      }
      return dir
    }
    const stale = { DVT_FAKE_TREE_T1: JSON.stringify({ write: { '.dvitest-run/modules': '{"run":"1-1-other","modules":[],"own":[]}' } }) }
    const red = await runRemote(fixture(true), { args: ['b.test'], env: stale })
    expect(red.calls).toEqual(['probe t1', 'run t1'])
    expect(red.output).toMatch(/target "t1": the module list is from another run[^\n]* — the run is RED/)
    expect(red.code).toBe(1)
    const ok = await runRemote(fixture(false), { args: ['b.test'], env: stale })
    wentAway(ok)
    expect(ok.code, ok.output).toBe(0)
  })
})

/** A blob report vitest 5 writes, listing no file. */
function blob(): string {
  return JSON.stringify([['1', '2', '3', null, 1, '4'], VERSION, [], [], {}])
}

describe('round 12, D: the tree check', () => {
  const blobId = (bytes: Buffer) => execFileSync('node', ['-e', `const c=require('crypto');process.stdout.write(c.createHash('sha1').update(Buffer.concat([Buffer.from('blob '+${bytes.length}+'\\0'),Buffer.from('${bytes.toString('hex')}','hex')])).digest('hex'))`], { encoding: 'utf8' })
  const sent = (files: Record<string, string>) => {
    const top = tempDir()
    for (const [f, b] of Object.entries(files)) put(join(top, f), b)
    put(join(top, SENT_FILE), JSON.stringify({ format: 'sha1', files: Object.entries(files).map(([f, b]) => [f, '100644', blobId(Buffer.from(b))]) }))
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
  it('a sent FILE named node_modules that changed: named; CONTROL: unchanged, it passes', () => {
    const top = sent({ 'node_modules': 'a\n', 'd/node_modules': 'b\n' })
    expect(check(top)).toEqual({ code: 0, err: '' })
    writeFileSync(join(top, 'd', 'node_modules'), 'B\n')
    expect(check(top).err).toMatch(/: d\/node_modules \(changed\)\. /)
  })
  it('a TRACKED file under node_modules that changed, or is missing, is named (the walk skips node_modules only for files not sent)', () => {
    const top = sent({ 'node_modules/patched/i.js': 'a\n', 'a.txt': 'x\n' })
    expect(check(top).code).toBe(0)
    writeFileSync(join(top, 'node_modules', 'patched', 'i.js'), 'A\n')
    put(join(top, 'node_modules', 'patched', 'extra.js'), 'x\n')
    expect(check(top).err).toMatch(/: node_modules\/patched\/i\.js \(changed\)\. /)
  })
  it('a nested `sub/.git/x` and `sub/.dvitest-run/x` that were not sent: named; CONTROL: the top’s `.git` and `.dvitest-run` are skipped', () => {
    const top = sent({ 'sub/a.txt': 'a\n' })
    put(join(top, '.git', 'HEAD'), 'x\n')
    put(join(top, '.dvitest-run', 'x'), 'x\n')
    expect(check(top)).toEqual({ code: 0, err: '' })
    put(join(top, 'sub', '.git', 'x'), 'x\n')
    put(join(top, 'sub', '.dvitest-run', 'x'), 'x\n')
    expect(check(top).err).toMatch(/: sub\/\.dvitest-run\/x \(not sent\), sub\/\.git\/x \(not sent\)\. /)
  })
})

describe('round 12, E: on rtest, ignore rules that match the run folder', () => {
  const run = async (ignore: string) => {
    const { rtestTransport } = await import('../src/remote/transports.js')
    const base = tempDir()
    const top = join(base, 'repo')
    mkdirSync(top, { recursive: true })
    git(top, 'init', '-q')
    writeFileSync(join(top, 'notes.txt'), 'n\n')
    writeFileSync(join(top, '.gitignore'), ignore)
    git(top, 'add', '.')
    git(top, 'commit', '-qm', 'h')
    const list = listSend(top, null)
    const stage = join(base, 'stage', 'repo')
    mkdirSync(stage, { recursive: true })
    const files = stageSend(list, stage)
    const sentFile = writeSent(stage, files.map((rel) => ({ rel, mode: '100644', sha: '0'.repeat(40) })))
    const home = tempDir()
    const rlog = join(home, 'rtest.log')
    let err = ''
    let code = -1
    await withFakeEnv({ FAKE_HOME: home, FAKE_RTEST_LOG: rlog }, async () => {
      const r = {
        target: { name: 'box', transport: 'rtest', host: 'h', ssh: [fakeSsh()], rtest: fakeRtest() },
        run: `${Date.now()}-1-${id()}`,
        top,
        cwd: top,
        script: 'true',
        history: { head: git(top, 'rev-parse', 'HEAD').trim(), base: null, repo: join(top, '.git') },
        gitDir: '.dvitest/git/k.git',
        signal: new AbortController().signal,
        onStderr: (c: Buffer) => {
          err += c.toString('utf8')
        },
        answerMs: 30_000,
        send: { dir: stage, files: [...files, sentFile] },
      } as unknown as TransportRun
      code = (await rtestTransport().run(r)).code
    })
    return { err, code, called: existsSync(rlog) && /^ARGS=/m.test(readFileSync(rlog, 'utf8')) }
  }
  it('`.dvitest-run/` ignored: not ready, rtest is not called; CONTROL: other ignores, rtest is called', async () => {
    const r = await run('.dvitest-run/\n')
    expect(r.code).toBe(125)
    expect(r.called).toBe(false)
    expect(r.err).toMatch(/dvitest: target not ready: rtest's git ignores a sent file in the staged copy[^\n]*\.dvitest-run\//)
    const ok = await run('x.log\n')
    expect(ok.called).toBe(true)
  })
})
