// Pins REVIEW ROUND 13 of remote runs: the config files AS VITE LOADED THEM, and dependencies DECLARED
// on a folder outside the tree. Real vitest runs of the basic fixture sent to the fake target
// (test/support/local-transport.mjs), and unit cells. Each failure cell has its control.
// - A, THE CONFIG ITEM reads each config path as vite resolved it (the root's, a folder project's, an
//   inline project's `extends` file), part by part, with the same construction as the test files
//   (`specPath` and the link rule): a config reached through a link git ignores is not sent, even when
//   the file it points to is. An ignored `vitest.config.js -> configs/strict.mjs` is found by vite's
//   default lookup before a tracked `vitest.config.mjs`; the target, which has no `vitest.config.js`,
//   would load the other one: the run stays here, naming it. CONTROL: the same link tracked goes, and
//   is RED there as here.
// - B, DECLARED DEPENDENCIES: a `file:`, `link:` or `portal:` spec in a sent package.json (each
//   dependency field, `overrides`, `resolutions`, `pnpm.overrides`) whose folder is outside the tree,
//   and an outside directory resolution in a sent lockfile (pnpm-lock.yaml, package-lock.json,
//   yarn.lock), keep the run here, naming the package and its spec: an install that COPIES the folder
//   leaves no link to see, and the target copies its own. CONTROLS: a `file:` spec inside the tree,
//   and a registry dependency, go.
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { declaredPackages, supportedShape, type ShapeFacts } from '../src/remote/shape.js'
import { cleanupFixtures, commandFor, fixtureEnv, tempDir } from './support/fixture.js'
import { freshRemote, git, outsideRoot, remoteEnv, runRemote } from './support/remote.js'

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
const wentAway = (r: { calls: string[]; output: string }) => {
  expect(r.calls, r.output).toEqual(['probe t1', 'run t1'])
  expect(r.output).not.toMatch(/this run stays here/)
}
const keptHere = (r: { calls: string[]; output: string }, why: RegExp) => {
  expect(r.calls, r.output).toEqual([])
  expect(r.output).toMatch(why)
}
const FLAG = `import { it, expect } from 'vitest'\nit('flag is old', () => { expect(process.env.FLAG).toBe('old') })\n`

/** A run with NO --config: vite looks the config up by its default names in the root. */
const runBare = (dir: string, args: string[], env: Record<string, string> = {}) =>
  new Promise<{ code: number | null; calls: string[]; output: string }>((res) => {
    const c = spawn(process.execPath, [commandFor('vitest'), 'run', '--root', dir, ...args], { cwd: dir, env: fixtureEnv(dir, remoteEnv(dir, env)), stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    c.stdout!.on('data', (d) => (output += d))
    c.stderr!.on('data', (d) => (output += d))
    c.on('close', (code) => {
      const f = join(dir, 'out.transport')
      res({ code, calls: existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean) : [], output })
    })
  })

describe('round 13, A: a config file is read as vite loaded it, links and all', () => {
  /** The tracked default config sets FLAG 'old'; `configs/strict.mjs` (tracked) sets FLAG 'new';
   *  `vitest.config.js` (looked up before `vitest.config.mjs`) is a link to it, ignored or not. */
  const strictLink = (ignored: boolean) => {
    const dir = freshRemote({}, outsideRoot())
    const cfg = readFileSync(join(dir, 'vitest.config.mjs'), 'utf8')
    writeFileSync(join(dir, 'vitest.config.mjs'), cfg.replace('test: { ...base },', "test: { ...base, env: { FLAG: 'old' } },"))
    put(join(dir, 'configs', 'strict.mjs'), cfg.replace(`import { base } from './base.mjs'\n`, '').replace('test: { ...base },', "test: { include: ['tests/**/*.test.mjs'], env: { FLAG: 'new' } },"))
    symlinkSync('configs/strict.mjs', join(dir, 'vitest.config.js'))
    if (ignored) appendFileSync(join(dir, '.gitignore'), '/vitest.config.js\n')
    put(join(dir, 'tests', 'f.test.mjs'), FLAG)
    commit(dir, 'a link to a tracked config')
    expect(git(dir, 'ls-files', 'vitest.config.js').trim()).toBe(ignored ? '' : 'vitest.config.js')
    return dir
  }

  it('an IGNORED link `vitest.config.js -> configs/strict.mjs` (tracked): RED here, and the run stays here before any transport call, naming vitest.config.js', async () => {
    const dir = strictLink(true)
    const here = await runBare(dir, ['f.test'], { DVITEST_LOCAL: '1' })
    expect(here.code, here.output).toBe(1)
    const away = await runBare(dir, ['f.test'])
    keptHere(away, /this run stays here — a config file this run loaded is not sent [^\n]*: vitest\.config\.js\. Move it into the repository and track it, or run here\./)
    expect(away.code, away.output).toBe(1)
  })

  it('CONTROL: the same link TRACKED: the run goes, and is RED there as here', async () => {
    const dir = strictLink(false)
    const away = await runBare(dir, ['f.test'])
    wentAway(away)
    expect(away.code, away.output).toBe(1)
    expect(away.output).toMatch(/flag is old/)
  })

  it("a folder project's config that is an IGNORED link (`pkg/vitest.config.mjs -> ../configs/pkg.config.mjs`, tracked): the run stays here, naming it", async () => {
    const dir = freshRemote({}, outsideRoot())
    const cfg = readFileSync(join(dir, 'vitest.config.mjs'), 'utf8')
    writeFileSync(join(dir, 'vitest.config.mjs'), cfg.replace('test: { ...base },', "test: { ...base, projects: [{ test: { name: 'main', include: ['tests/b.test.mjs'] } }, 'pkg'] },"))
    put(join(dir, 'configs', 'pkg.config.mjs'), `export default { test: { name: 'p', include: ['tests/**/*.test.mjs'], env: { FLAG: 'new' } } }\n`)
    put(join(dir, 'pkg', 'tests', 'f.test.mjs'), FLAG)
    symlinkSync('../configs/pkg.config.mjs', join(dir, 'pkg', 'vitest.config.mjs'))
    appendFileSync(join(dir, '.gitignore'), '/pkg/vitest.config.mjs\n')
    commit(dir, 'a folder project whose config is an ignored link')
    const away = await runRemote(dir, { args: ['f.test'] })
    keptHere(away, /this run stays here — a config file this run loaded is not sent [^\n]*: pkg\/vitest\.config\.mjs\. /)
  })

  it("an inline project's `extends: './ext.mjs'`, an IGNORED link to a tracked file: the run stays here, naming it", async () => {
    const dir = freshRemote({}, outsideRoot())
    put(join(dir, 'configs', 'ext.mjs'), `export default { test: { env: { FLAG: 'new' } } }\n`)
    symlinkSync('configs/ext.mjs', join(dir, 'ext.mjs'))
    appendFileSync(join(dir, '.gitignore'), '/ext.mjs\n')
    const cfg = readFileSync(join(dir, 'vitest.config.mjs'), 'utf8')
    writeFileSync(join(dir, 'vitest.config.mjs'), cfg.replace('test: { ...base },', "test: { ...base, projects: [{ test: { name: 'main', include: ['tests/b.test.mjs'] } }, { extends: './ext.mjs', test: { name: 'p', include: ['tests/f.test.mjs'] } }] },"))
    put(join(dir, 'tests', 'f.test.mjs'), FLAG)
    commit(dir, 'an inline project extends an ignored link')
    const away = await runRemote(dir, { args: ['f.test'] })
    keptHere(away, /this run stays here — a config file this run loaded is not sent [^\n]*: ext\.mjs\. /)
  })

  it('unit: a config path through a link that is not sent is named, though the file it reaches is sent; CONTROL: the link sent (keeping to the link rule): nothing', () => {
    const top = tempDir()
    put(join(top, 'configs', 'a.mjs'), '')
    symlinkSync('configs/a.mjs', join(top, 'vitest.config.mjs'))
    const facts = (configs: string[], sent: string[]): ShapeFacts => ({
      history: null,
      nested: [],
      filters: [],
      top,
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
    const ok = facts([join(top, 'vitest.config.mjs')], ['configs/a.mjs', 'vitest.config.mjs'])
    expect(supportedShape({ ...ok, links: new Map([['vitest.config.mjs', 'configs/a.mjs']]) })).toBeNull()
    const notSent = supportedShape(facts([join(top, 'vitest.config.mjs')], ['configs/a.mjs']))
    expect(notSent?.item).toBe('config')
    expect(notSent?.line).toMatch(/: vitest\.config\.mjs\. /)
  })
})

describe('round 13, B: a dependency declared on a folder outside the tree', () => {
  /** A package `shared-cfg` exporting FLAG: 'new' next to the tree, 'old' next to the tree on the target. */
  const sharedPkg = (dir: string) => {
    const pkg = (flag: string) => ({ 'package.json': JSON.stringify({ name: 'shared-cfg', type: 'module', main: 'index.mjs' }), 'index.mjs': `export const FLAG = '${flag}'\n` })
    for (const [f, b] of Object.entries(pkg('new'))) put(join(dirname(dir), 'shared-cp', f), b)
    for (const [f, b] of Object.entries(pkg('old'))) put(join(dir, 'target-beside', 'shared-cp', f), b)
    return pkg
  }
  const declare = (dir: string, deps: Record<string, string>) => {
    const p = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...p, dependencies: deps }, null, 2))
  }
  const useInConfig = (dir: string) => writeFileSync(join(dir, 'base.mjs'), `import { FLAG } from 'shared-cfg'\nexport const base = { include: ['tests/**/*.test.mjs'], globalSetup: ['./global-setup.mjs'], setupFiles: ['./setup-file.mjs'], env: { FLAG } }\n`)

  it("pnpm `file:../shared-cp` (a COPY in .pnpm, a link into node_modules), imported by the config: RED here; the run stays here, naming the package and its spec", async () => {
    const dir = freshRemote({}, outsideRoot())
    const pkg = sharedPkg(dir)
    const store = join(dir, 'node_modules', '.pnpm', 'shared-cfg@file+..+shared-cp', 'node_modules', 'shared-cfg')
    for (const [f, b] of Object.entries(pkg('new'))) put(join(store, f), b)
    symlinkSync('.pnpm/shared-cfg@file+..+shared-cp/node_modules/shared-cfg', join(dir, 'node_modules', 'shared-cfg'))
    declare(dir, { 'shared-cfg': 'file:../shared-cp' })
    put(join(dir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      shared-cfg:\n        specifier: file:../shared-cp\n        version: file:../shared-cp\n\npackages:\n\n  shared-cfg@file:../shared-cp:\n    resolution: {directory: ../shared-cp, type: directory}\n")
    useInConfig(dir)
    put(join(dir, 'tests', 'f.test.mjs'), FLAG)
    commit(dir, 'a config imports a pnpm file: package')
    const here = await runRemote(dir, { args: ['f.test'], env: { DVITEST_LOCAL: '1' } })
    expect(here.code, here.output).toBe(1)
    const away = await runRemote(dir, { args: ['f.test'] })
    keptHere(away, /this run stays here — a dependency is declared on a folder outside the tree[^\n]*: shared-cfg \(file:\.\.\/shared-cp, package\.json\)\. Move the package into the repository, or run here\./)
    expect(away.output).not.toMatch(/as a copy/)
  })

  it('an install that COPIES `file:../shared-cp` (yarn 1, npm --install-links): the run stays here, naming the package and its spec', async () => {
    const dir = freshRemote({ opts: { install: 'mkdir -p node_modules/shared-cfg && cp ../shared-cp/index.mjs ../shared-cp/package.json node_modules/shared-cfg/' } }, outsideRoot())
    const pkg = sharedPkg(dir)
    for (const [f, b] of Object.entries(pkg('new'))) put(join(dir, 'node_modules', 'shared-cfg', f), b)
    declare(dir, { 'shared-cfg': 'file:../shared-cp' })
    useInConfig(dir)
    put(join(dir, 'tests', 'f.test.mjs'), FLAG)
    commit(dir, 'a config imports a copied file: package')
    const away = await runRemote(dir, { args: ['f.test'] })
    keptHere(away, /this run stays here — a dependency is declared on a folder outside the tree[^\n]*: shared-cfg \(file:\.\.\/shared-cp, package\.json\)\. /)
  })

  it('CONTROL: `file:./packages/wpkg` inside the tree (copied by the install): the run goes, green', async () => {
    const dir = freshRemote({ opts: { install: 'mkdir -p node_modules/wpkg && cp packages/wpkg/index.mjs packages/wpkg/package.json node_modules/wpkg/' } }, outsideRoot())
    put(join(dir, 'packages', 'wpkg', 'package.json'), JSON.stringify({ name: 'wpkg', type: 'module', main: 'index.mjs' }))
    put(join(dir, 'packages', 'wpkg', 'index.mjs'), `export const FLAG = 'old'\n`)
    put(join(dir, 'node_modules', 'wpkg', 'package.json'), JSON.stringify({ name: 'wpkg', type: 'module', main: 'index.mjs' }))
    put(join(dir, 'node_modules', 'wpkg', 'index.mjs'), `export const FLAG = 'old'\n`)
    declare(dir, { wpkg: 'file:./packages/wpkg' })
    // the lockfile pnpm writes for it (round 16: a manifest that declares a dependency needs one)
    put(join(dir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      wpkg:\n        specifier: file:./packages/wpkg\n        version: file:packages/wpkg\n\npackages:\n\n  wpkg@file:packages/wpkg:\n    resolution: {directory: packages/wpkg, type: directory}\n")
    put(join(dir, 'tests', 'f.test.mjs'), `import { it, expect } from 'vitest'\nimport { FLAG } from 'wpkg'\nit('flag is old', () => { expect(FLAG).toBe('old') })\n`)
    commit(dir, 'a file: package inside the tree')
    const away = await runRemote(dir, { args: ['f.test'] })
    wentAway(away)
    expect(away.code, away.output).toBe(0)
  })

  describe('finding them (unit)', () => {
    const tree = (files: Record<string, string>) => {
      const outer = tempDir()
      const top = join(outer, 'top')
      for (const [f, b] of Object.entries(files)) put(join(top, f), b)
      return { top, sent: Object.keys(files) }
    }
    const pj = (o: Record<string, unknown>) => JSON.stringify({ name: 'top', ...o })

    it('every dependency field, overrides (nested), resolutions and pnpm.overrides: each outside spec named with its file; a Yarn PnP `portal:` too', () => {
      const { top, sent } = tree({
        'package.json': pj({
          dependencies: { a: 'file:../a' },
          devDependencies: { b: 'link:../../b' },
          optionalDependencies: { c: 'portal:../c' },
          peerDependencies: { d: 'file:../d' },
          overrides: { x: { e: 'file:../e' } },
          resolutions: { f: 'portal:../f' },
          pnpm: { overrides: { g: 'link:../g' } },
        }),
        'packages/w/package.json': pj({ dependencies: { h: 'file:../../../h' } }),
      })
      expect(declaredPackages(top, sent).map((d) => `${d.name} (${d.spec}, ${d.file})`)).toEqual([
        'a (file:../a, package.json)',
        'b (link:../../b, package.json)',
        'c (portal:../c, package.json)',
        'd (file:../d, package.json)',
        'e (file:../e, package.json)',
        'f (portal:../f, package.json)',
        'g (link:../g, package.json)',
        'h (file:../../../h, packages/w/package.json)',
      ])
    })

    it('a Yarn PnP `portal:../x` alone: named, and the item keeps the run here with the advice to move it in', () => {
      const { top, sent } = tree({ 'package.json': pj({ dependencies: { x: 'portal:../x' } }) })
      const declared = declaredPackages(top, sent)
      expect(declared).toEqual([{ name: 'x', spec: 'portal:../x', file: 'package.json' }])
      const f = supportedShape({ history: null, nested: [], filters: [], top, specs: [], sent, links: new Map(), configs: [], packages: [], declared, code: [], unlocked: [], ownAllowOnly: [], ssh: [], selection: null, folders: { content: [], queue: null } })
      expect(f?.item).toBe('packages')
      expect(f?.line).toMatch(/: x \(portal:\.\.\/x, package\.json\)\. Move the package into the repository, or run here\.$/)
      expect(f?.journal).toBe('declared: x')
    })

    it('CONTROLS: `file:./packages/x` inside the tree, a registry range, `workspace:*`, an `npm:` alias, a git url: none named', () => {
      const { top, sent } = tree({
        'package.json': pj({ dependencies: { x: 'file:./packages/x', r: '^1.2.3', w: 'workspace:*', n: 'npm:left-pad@1', g: 'github:o/r' }, overrides: { x: 'file:./packages/x' } }),
        'packages/x/package.json': pj({ dependencies: { y: 'file:../y' } }),
      })
      expect(declaredPackages(top, sent)).toEqual([])
    })

    it('a file: spec inside the tree by text but through a link out of it: named', () => {
      const { top, sent } = tree({ 'package.json': pj({ dependencies: { v: 'file:./vendor/v' } }) })
      mkdirSync(join(dirname(top), 'away', 'v'), { recursive: true })
      symlinkSync('../away', join(top, 'vendor'))
      expect(declaredPackages(top, sent).map((d) => d.name)).toEqual(['v'])
    })

    it('a package.json under node_modules (an installed package, tracked) is not a manifest of the tree: not read', () => {
      const { top, sent } = tree({ 'node_modules/z/package.json': pj({ dependencies: { q: 'file:../../../q' } }) })
      expect(declaredPackages(top, sent)).toEqual([])
    })

    it('THE LOCKFILES: a pnpm directory resolution, an npm link or file: entry, a yarn file:/link:/portal: entry outside the tree: each named; CONTROL: the same inside the tree: none', () => {
      const pnpm = (d: string) => `lockfileVersion: '9.0'\n\npackages:\n\n  s@file:${d}:\n    resolution: {directory: ${d}, type: directory}\n`
      const npm = (d: string) => JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'top' }, 'node_modules/l': { resolved: d, link: true }, 'node_modules/m': { version: '1.0.0', resolved: `file:${d}` } } })
      const yarn = (d: string) => `"y@file:${d}":\n  version "1.0.0"\n\n"z@portal:${d}::locator=top%40workspace%3A.":\n  version: 0.0.0-use.local\n  resolution: "z@portal:${d}::locator=top%40workspace%3A."\n`
      const out = tree({ 'pnpm-lock.yaml': pnpm('../s'), 'package-lock.json': npm('../l'), 'yarn.lock': yarn('../y') })
      expect(declaredPackages(out.top, out.sent).map((d) => `${d.name} (${d.spec}, ${d.file})`)).toEqual([
        'l (../l, package-lock.json)',
        'm (file:../l, package-lock.json)',
        's (directory ../s, pnpm-lock.yaml)',
        'y (file:../y, yarn.lock)',
        'z (portal:../y, yarn.lock)',
      ])
      const inside = tree({ 'pnpm-lock.yaml': pnpm('packages/s'), 'package-lock.json': npm('packages/l'), 'yarn.lock': yarn('./packages/y'), 'packages/s/a': '', 'packages/l/a': '', 'packages/y/a': '' })
      expect(declaredPackages(inside.top, inside.sent)).toEqual([])
    })

    it('a yarn 1 lockfile entry for a spec a sent workspace manifest declares inside the tree (relative to that manifest): not named', () => {
      const { top, sent } = tree({
        'yarn.lock': `"b@file:../b":\n  version "1.0.0"\n`,
        'packages/a/package.json': pj({ dependencies: { b: 'file:../b' } }),
        'packages/b/package.json': pj({}),
      })
      expect(declaredPackages(top, sent)).toEqual([])
    })
  })
})
