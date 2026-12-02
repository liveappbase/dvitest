// Pins REVIEW ROUND 14b of remote runs: an install can be changed by CODE, not only by declared specs,
// and code cannot be read for what it adds. A sent file that can change what the install resolves
// keeps the run here, naming the file and why (`installCode`): a pnpmfile (`.pnpmfile.cjs`,
// `.pnpmfile.mjs`), a `pnpmfile` / `global-pnpmfile` setting in a sent `.npmrc` or
// pnpm-workspace.yaml, a pnpm config-dependency plugin (its pnpmfile runs), and a sent `.yarnrc.yml`
// with `packageExtensions` or `plugins`. Real vitest runs of the basic fixture sent to the fake target
// (test/support/local-transport.mjs), and unit cells.
// - A, THE WHOLE RUN: a sent `.pnpmfile.cjs` whose readPackage gives `dep` a `link:../helper`, with no
//   lockfile sent, as pnpm 10 lays it out (a link deep in `.pnpm`, none at the top): RED here, and the
//   run stays here naming `.pnpmfile.cjs`. CONTROLS: the same tree with no pnpmfile (helper inside
//   the tree) goes, green; a sent `.yarnrc.yml` with only `nodeLinker: node-modules` goes, green.
// - B, EACH FILE (unit), each with a control that is not named: `.yarnrc.yml` with `packageExtensions`
//   and with `plugins` (CONTROL: `nodeLinker` only, a key in a comment); `.npmrc` and
//   pnpm-workspace.yaml settings (CONTROL: a registry, `packages`, a config dependency that is not a
//   plugin); a pnpmfile at any depth (CONTROL: under node_modules, a name pnpm does not read).
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import * as shape from '../src/remote/shape.js'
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
const wentAway = (r: { calls: string[]; output: string }) => {
  expect(r.calls, r.output).toEqual(['probe t1', 'run t1'])
  expect(r.output).not.toMatch(/this run stays here/)
}
const keptHere = (r: { calls: string[]; output: string }, why: RegExp) => {
  expect(r.calls, r.output).toEqual([])
  expect(r.output).toMatch(why)
}
const STAYS = 'this run stays here — a sent file can change what the install resolves'
const pkgFiles = (name: string, flag: string) => ({ 'package.json': JSON.stringify({ name, version: '1.0.0', type: 'module', main: 'index.mjs' }), 'index.mjs': `export const FLAG = '${flag}'\n` })
const flagTest = (mod: string) => `import { it, expect } from 'vitest'\nimport { FLAG } from '${mod}'\nit('flag is old', () => { expect(FLAG).toBe('old') })\n`
const setDeps = (dir: string, extra: Record<string, unknown>) => {
  const p = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...p, ...extra }, null, 2))
}

describe('round 14b, A: a sent file that can change what the install resolves (a whole run)', () => {
  const STORE = 'node_modules/.pnpm/dep@file+vendor+dep/node_modules'
  /** As pnpm 10 lays it out with no lockfile: root depends on `dep: file:./vendor/dep` (copied into
   *  .pnpm), and dep gets `helper` through a link pnpm made in .pnpm, to `helperAt` (from the top).
   *  `pnpmfile`: a sent `.pnpmfile.cjs` adds that dependency; without it, vendor/dep declares it
   *  (inside the tree). The install on the target makes the same layout. */
  const tree = (o: { pnpmfile: boolean; inside: boolean; yarnrc?: string }) => {
    const helperAt = o.inside ? 'packages/helper' : '../helper'
    const linkText = `../../../../${helperAt}`
    const install = `mkdir -p ${STORE}/dep && cp vendor/dep/index.mjs vendor/dep/package.json ${STORE}/dep/ && ln -s ${linkText} ${STORE}/helper && ln -s .pnpm/dep@file+vendor+dep/node_modules/dep node_modules/dep`
    const dir = freshRemote({ opts: { install } }, outsideRoot())
    if (o.inside) for (const [f, b] of Object.entries(pkgFiles('helper', 'old'))) put(join(dir, 'packages', 'helper', f), b)
    else {
      for (const [f, b] of Object.entries(pkgFiles('helper', 'new'))) put(join(dirname(dir), 'helper', f), b)
      for (const [f, b] of Object.entries(pkgFiles('helper', 'old'))) put(join(dir, 'target-beside', 'helper', f), b)
    }
    const depDeps = o.pnpmfile ? {} : { dependencies: { helper: `link:../../${helperAt}` } }
    put(join(dir, 'vendor', 'dep', 'package.json'), JSON.stringify({ name: 'dep', version: '1.0.0', type: 'module', main: 'index.mjs', ...depDeps }))
    put(join(dir, 'vendor', 'dep', 'index.mjs'), `export { FLAG } from 'helper'\n`)
    // the local install, as pnpm made it
    mkdirSync(join(dir, STORE, 'dep'), { recursive: true })
    for (const f of ['index.mjs', 'package.json']) writeFileSync(join(dir, STORE, 'dep', f), readFileSync(join(dir, 'vendor', 'dep', f)))
    symlinkSync(linkText, join(dir, STORE, 'helper'))
    symlinkSync('.pnpm/dep@file+vendor+dep/node_modules/dep', join(dir, 'node_modules', 'dep'))
    setDeps(dir, { dependencies: { dep: 'file:./vendor/dep' } })
    if (o.pnpmfile) {
      put(
        join(dir, '.pnpmfile.cjs'),
        `module.exports = { hooks: { readPackage(pkg) { if (pkg.name === 'dep') pkg.dependencies = { ...pkg.dependencies, helper: 'link:${helperAt}' }; return pkg } } }\n`,
      )
    }
    if (o.yarnrc !== undefined) put(join(dir, '.yarnrc.yml'), o.yarnrc)
    // the controls send the lockfile pnpm writes (round 16: a manifest that declares a dependency
    // needs one); the pnpmfile cell sends none
    if (o.inside) {
      put(
        join(dir, 'pnpm-lock.yaml'),
        "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      dep:\n        specifier: file:./vendor/dep\n        version: file:vendor/dep\n\npackages:\n\n  dep@file:vendor/dep:\n    resolution: {directory: vendor/dep, type: directory}\n\nsnapshots:\n\n  dep@file:vendor/dep:\n    dependencies:\n      helper: link:packages/helper\n",
      )
    }
    put(join(dir, 'tests', 'f.test.mjs'), flagTest('dep'))
    commit(dir, 'an install hook')
    return dir
  }

  it('a sent `.pnpmfile.cjs` whose readPackage adds an outside `link:../helper` (no lockfile sent): RED here; the run stays here, naming `.pnpmfile.cjs`', async () => {
    const dir = tree({ pnpmfile: true, inside: false })
    const here = await runRemote(dir, { args: ['f.test'], env: { DVITEST_LOCAL: '1' } })
    expect(here.code, here.output).toBe(1)
    const away = await runRemote(dir, { args: ['f.test'] })
    keptHere(away, new RegExp(`${STAYS}[^\\n]*: \\.pnpmfile\\.cjs \\(a pnpmfile\\)\\. `))
    expect(away.code, away.output).toBe(1)
  })

  it('CONTROL: the same tree with no pnpmfile (helper inside the tree, declared by vendor/dep): the run goes, green', async () => {
    const away = await runRemote(tree({ pnpmfile: false, inside: true }), { args: ['f.test'] })
    wentAway(away)
    expect(away.code, away.output).toBe(0)
  })

  it('CONTROL: the same, with a sent `.yarnrc.yml` that sets only `nodeLinker: node-modules`: the run goes, green', async () => {
    const away = await runRemote(tree({ pnpmfile: false, inside: true, yarnrc: 'nodeLinker: node-modules\n' }), { args: ['f.test'] })
    wentAway(away)
    expect(away.code, away.output).toBe(0)
  })
})

describe('round 14b, B: each file (unit)', () => {
  const named = (files: Record<string, string>) => {
    const top = join(tempDir(), 'top')
    for (const [f, b] of Object.entries(files)) put(join(top, f), b)
    return shape.installCode(top, Object.keys(files)).map((c) => `${c.file} (${c.why})`)
  }

  it('a `.yarnrc.yml` with `packageExtensions`: named', () => {
    expect(named({ '.yarnrc.yml': 'nodeLinker: node-modules\npackageExtensions:\n  dep@*:\n    dependencies:\n      helper: "portal:../helper"\n' })).toEqual(['.yarnrc.yml (packageExtensions)'])
  })

  it('a `.yarnrc.yml` with `plugins` (in a subfolder too): named', () => {
    expect(named({ 'app/.yarnrc.yml': 'plugins:\n  - path: .yarn/plugins/x.cjs\n    spec: "./x.cjs"\n' })).toEqual(['app/.yarnrc.yml (plugins)'])
    expect(named({ '.yarnrc.yml': '"plugins": [".yarn/plugins/x.cjs"]\n' })).toEqual(['.yarnrc.yml (plugins)'])
  })

  it('CONTROLS: a `.yarnrc.yml` with only `nodeLinker`, or with the keys only in a comment or a value: none named', () => {
    expect(named({ '.yarnrc.yml': 'nodeLinker: node-modules\n' })).toEqual([])
    expect(named({ '.yarnrc.yml': '# plugins:\n#   - x\nnodeLinker: node-modules\nnpmRegistryServer: "https://example.com/plugins:"\n' })).toEqual([])
  })

  it('a pnpmfile, `.pnpmfile.cjs` or `.pnpmfile.mjs`, at any depth: named', () => {
    expect(named({ '.pnpmfile.cjs': 'module.exports = {}\n', 'pkg/.pnpmfile.mjs': 'export const hooks = {}\n' })).toEqual(['.pnpmfile.cjs (a pnpmfile)', 'pkg/.pnpmfile.mjs (a pnpmfile)'])
  })

  it("CONTROLS: a pnpmfile under node_modules (an installed package's), and names pnpm does not read: none named", () => {
    expect(named({ 'node_modules/x/.pnpmfile.cjs': '', 'pnpmfile.cjs': '', '.pnpmfile.cjs.bak': '', 'x.pnpmfile.cjs': '' })).toEqual([])
  })

  it('a `pnpmfile` or `global-pnpmfile` setting in a sent `.npmrc`: named', () => {
    expect(named({ '.npmrc': 'registry=https://example.com/\npnpmfile=hooks/x.cjs\n' })).toEqual(['.npmrc (the pnpmfile setting)'])
    expect(named({ '.npmrc': 'global-pnpmfile = ../x.cjs\n' })).toEqual(['.npmrc (the global-pnpmfile setting)'])
  })

  it('`pnpmfile`, `globalPnpmfile` and a config-dependency plugin in a sent pnpm-workspace.yaml, a plugin in package.json `pnpm.configDependencies`: named', () => {
    expect(named({ 'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\npnpmfile:\n  - hooks/a.cjs\n" })).toEqual(['pnpm-workspace.yaml (the pnpmfile setting)'])
    expect(named({ 'pnpm-workspace.yaml': 'globalPnpmfile: ../x.cjs\n' })).toEqual(['pnpm-workspace.yaml (the globalPnpmfile setting)'])
    expect(named({ 'pnpm-workspace.yaml': 'configDependencies:\n  "@pnpm/plugin-x": "1.0.0+sha512-abc"\n' })).toEqual(['pnpm-workspace.yaml (a config-dependency plugin, @pnpm/plugin-x)'])
    expect(named({ 'package.json': JSON.stringify({ pnpm: { configDependencies: { 'pnpm-plugin-y': '1.0.0+sha512-abc' } } }) })).toEqual(['package.json (a config-dependency plugin, pnpm-plugin-y)'])
  })

  it('CONTROLS: a `.npmrc` with a registry, a pnpm-workspace.yaml with `packages` and a config dependency that is not a plugin, a package.json with no pnpm field: none named', () => {
    expect(
      named({
        '.npmrc': 'registry=https://example.com/\n; pnpmfile=x.cjs\n# global-pnpmfile=y.cjs\n',
        'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\nconfigDependencies:\n  my-config: \"1.0.0+sha512-abc\"\n",
        'package.json': JSON.stringify({ name: 'top', dependencies: { a: '^1.0.0' } }),
      }),
    ).toEqual([])
  })

  it('the shape: a run with install code stays here (item packages), its line naming each file and why; CONTROL: none, it goes', () => {
    const base: shape.ShapeFacts = { history: null, nested: [], filters: [], top: '/w/top', specs: [], sent: [], links: new Map(), configs: [], packages: [], declared: [], code: [], unlocked: [], ownAllowOnly: [], ssh: [], selection: null, folders: { content: [], queue: null } }
    expect(shape.supportedShape(base)).toBeNull()
    const f = shape.supportedShape({ ...base, code: [{ file: '.pnpmfile.cjs', why: 'a pnpmfile' }, { file: '.yarnrc.yml', why: 'plugins' }] })
    expect(f?.item).toBe('packages')
    expect(f?.line).toMatch(/: \.pnpmfile\.cjs \(a pnpmfile\), \.yarnrc\.yml \(plugins\)\. /)
    expect(f?.journal).toBe('install code: .pnpmfile.cjs, .yarnrc.yml')
  })
})
