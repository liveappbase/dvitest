// Pins REVIEW ROUND 14 of remote runs: a dependency DECLARED on a folder outside the tree, read with
// the package managers' OWN grammar of a local spec (`localPath`, one construction for the manifests,
// every lockfile and pnpm-workspace.yaml). Real vitest runs of the basic fixture sent to the fake
// target (test/support/local-transport.mjs), and unit cells. Each failure cell has its control.
// - A, THE GRAMMAR: `file:`, `link:`, `portal:`, `exec:` and `git+file:` specs, and a BARE spec that
//   starts with `.`, `/` or `~/`, or a drive letter (npm, yarn 1 and pnpm read each as a folder or a
//   file here); `~` is the home folder. An install that COPIES `../shared-cp` (no link to see) keeps
//   the run here, naming the package, its spec and the file, whether the manifest or only a yarn 1
//   lockfile names it; one unit cell per form (a manifest, a yarn 1 key, a yarn berry `exec:` key, an
//   npm lockfile's git+file, v1 and root entries). CONTROLS: a bare `./packages/x` inside the tree
//   goes; a registry range, `npm:`, `github:`, `workspace:*` and `file:./x` inside are not named.
// - B, PNPM'S DEEP LINKS: every `link:`/`file:` value of a sent pnpm-lock.yaml (importer values from
//   that importer's folder; snapshot, package and `overrides` values from the lockfile's), and the
//   `overrides`/`packageExtensions` of pnpm-workspace.yaml and package.json's `pnpm.packageExtensions`
//   (a run with no lockfile sent). A `link:../helper` pulled in through `packageExtensions` or through
//   the workspace's `overrides`, as pnpm 10 lays it out (a link in `.pnpm`, not at the top), keeps the
//   run here naming `helper`. CONTROL: the same tree with every deep link inside the tree goes, green.
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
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
const STAYS = 'this run stays here — a dependency is declared on a folder outside the tree'
const pkgFiles = (name: string, flag: string) => ({ 'package.json': JSON.stringify({ name, version: '1.0.0', type: 'module', main: 'index.mjs' }), 'index.mjs': `export const FLAG = '${flag}'\n` })
const flagTest = (mod: string) => `import { it, expect } from 'vitest'\nimport { FLAG } from '${mod}'\nit('flag is old', () => { expect(FLAG).toBe('old') })\n`
const setDeps = (dir: string, extra: Record<string, unknown>) => {
  const p = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...p, ...extra }, null, 2))
}

describe('round 14, A: a local spec is read with the package managers\' own grammar', () => {
  /** `shared-cfg` exports FLAG 'new' next to the tree (and in the local install, a COPY), 'old' next
   *  to the tree on the target; the install on the target copies its own `../shared-cp`. */
  const copied = (declare: (dir: string) => void) => {
    const dir = freshRemote({ opts: { install: 'mkdir -p node_modules/shared-cfg && cp ../shared-cp/index.mjs ../shared-cp/package.json node_modules/shared-cfg/' } }, outsideRoot())
    for (const [f, b] of Object.entries(pkgFiles('shared-cfg', 'new'))) {
      put(join(dirname(dir), 'shared-cp', f), b)
      put(join(dir, 'node_modules', 'shared-cfg', f), b)
    }
    for (const [f, b] of Object.entries(pkgFiles('shared-cfg', 'old'))) put(join(dir, 'target-beside', 'shared-cp', f), b)
    declare(dir)
    put(join(dir, 'tests', 'f.test.mjs'), flagTest('shared-cfg'))
    commit(dir, 'a copied dependency')
    return dir
  }

  it('an install that COPIES the BARE spec `../shared-cp` (yarn 1, npm): RED here; the run stays here, naming `shared-cfg (../shared-cp, package.json)`', async () => {
    const dir = copied((d) => setDeps(d, { dependencies: { 'shared-cfg': '../shared-cp' } }))
    const here = await runRemote(dir, { args: ['f.test'], env: { DVITEST_LOCAL: '1' } })
    expect(here.code, here.output).toBe(1)
    const away = await runRemote(dir, { args: ['f.test'] })
    keptHere(away, new RegExp(`${STAYS}[^\\n]*: shared-cfg \\(\\.\\./shared-cp, package\\.json\\)\\. Move the package into the repository, or run here\\.`))
    expect(away.code, away.output).toBe(1)
  })

  it('the same, where ONLY a yarn 1 lockfile names the spec (`shared-cfg@../shared-cp:`): the run stays here, naming it with yarn.lock', async () => {
    const dir = copied((d) => put(join(d, 'yarn.lock'), '# yarn lockfile v1\n\n\nshared-cfg@../shared-cp:\n  version "1.0.0"\n'))
    const away = await runRemote(dir, { args: ['f.test'] })
    keptHere(away, new RegExp(`${STAYS}[^\\n]*: shared-cfg \\(\\.\\./shared-cp, yarn\\.lock\\)\\. `))
  })

  it('CONTROL: the bare spec `./packages/wpkg` inside the tree (copied by the install): the run goes, green', async () => {
    const dir = freshRemote({ opts: { install: 'mkdir -p node_modules/wpkg && cp packages/wpkg/index.mjs packages/wpkg/package.json node_modules/wpkg/' } }, outsideRoot())
    for (const [f, b] of Object.entries(pkgFiles('wpkg', 'old'))) {
      put(join(dir, 'packages', 'wpkg', f), b)
      put(join(dir, 'node_modules', 'wpkg', f), b)
    }
    setDeps(dir, { dependencies: { wpkg: './packages/wpkg' } })
    // the lockfile pnpm writes for it (round 16: a manifest that declares a dependency needs one)
    put(join(dir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      wpkg:\n        specifier: ./packages/wpkg\n        version: file:packages/wpkg\n\npackages:\n\n  wpkg@file:packages/wpkg:\n    resolution: {directory: packages/wpkg, type: directory}\n")
    put(join(dir, 'tests', 'f.test.mjs'), flagTest('wpkg'))
    commit(dir, 'a bare spec inside the tree')
    const away = await runRemote(dir, { args: ['f.test'] })
    wentAway(away)
    expect(away.code, away.output).toBe(0)
  })

  describe('each form (unit)', () => {
    const tree = (files: Record<string, string>) => {
      const top = join(tempDir(), 'top')
      for (const [f, b] of Object.entries(files)) put(join(top, f), b)
      return { top, sent: Object.keys(files) }
    }
    const pj = (o: Record<string, unknown>) => JSON.stringify({ name: 'top', ...o })
    const named = (files: Record<string, string>) => {
      const { top, sent } = tree(files)
      return shape.declaredPackages(top, sent).map((d) => `${d.name} (${d.spec}, ${d.file})`)
    }
    const dep = (spec: string) => ({ 'package.json': pj({ dependencies: { x: spec } }) })

    it.each([
      ['a bare `../x`', '../x'],
      ['a bare `/opt/x`', '/opt/x'],
      ['a bare `~/x` (the home folder)', '~/x'],
      ['`file:~/x` (the home folder)', 'file:~/x'],
      ['a bare tarball `../x.tgz`', '../x.tgz'],
      ['`git+file:///opt/repo`', 'git+file:///opt/repo'],
      ['yarn `exec:../gen.js`', 'exec:../gen.js'],
      ['a drive letter `C:/x`', 'C:/x'],
      ['a bare `..`', '..'],
    ])('a manifest with %s: named', (_what, spec) => {
      expect(named(dep(spec))).toEqual([`x (${spec}, package.json)`])
    })

    it('a yarn 1 lockfile key with a bare spec `x@../x`: named', () => {
      expect(named({ 'yarn.lock': '# yarn lockfile v1\n\n\nx@../x, x@/opt/x:\n  version "1.0.0"\n' })).toEqual(['x (../x, yarn.lock)'])
    })

    it('a yarn berry lockfile key with `exec:` (`"x@exec:../gen.js::locator=…"`): named', () => {
      expect(named({ 'yarn.lock': '__metadata:\n  version: 8\n\n"x@exec:../gen.js::locator=top%40workspace%3A.":\n  version: 0.0.0-use.local\n' })).toEqual(['x (exec:../gen.js, yarn.lock)'])
    })

    it('an npm lockfile: a `git+file:` resolution, a v1 `dependencies` entry, and the root entry\'s bare spec: each named', () => {
      expect(named({ 'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/g': { resolved: 'git+file:///opt/repo#abc' } } }) })).toEqual(['g (git+file:///opt/repo#abc, package-lock.json)'])
      expect(named({ 'package-lock.json': JSON.stringify({ lockfileVersion: 1, dependencies: { a: { version: '1.0.0', dependencies: { v: { version: 'file:../v' } } } } }) })).toEqual(['v (file:../v, package-lock.json)'])
      expect(named({ 'npm-shrinkwrap.json': JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'top', dependencies: { r: '../r' } } } }) })).toEqual(['r (../r, npm-shrinkwrap.json)'])
    })

    it('`~` is the home folder: `~/x` is named only when that folder is outside the tree (the home folder pointed above the tree: a spec into it is not named; CONTROL: one beside it is)', () => {
      const { top, sent } = tree({ 'package.json': '{}' })
      vi.stubEnv('HOME', dirname(top))
      try {
        expect(homedir()).toBe(dirname(top))
        writeFileSync(join(top, 'package.json'), pj({ dependencies: { x: `~/${relative(homedir(), join(top, 'x'))}` } }))
        expect(shape.declaredPackages(top, sent)).toEqual([])
        writeFileSync(join(top, 'package.json'), pj({ dependencies: { x: '~/beside/x' } }))
        expect(shape.declaredPackages(top, sent).map((d) => d.spec)).toEqual(['~/beside/x'])
      } finally {
        vi.unstubAllEnvs()
      }
    })

    it('CONTROLS: a bare `./packages/x` and `.` inside the tree, `file:./x` inside, a registry range, `npm:`, `github:o/r`, `workspace:*`, a tag, a url: none named', () => {
      expect(
        named({
          'package.json': pj({
            dependencies: { b: './packages/x', d: '.', f: 'file:./x', r: '^1.2.3', n: 'npm:left-pad@1', g: 'github:o/r', w: 'workspace:*', t: 'latest', u: 'https://example.com/x.tgz' },
          }),
          'yarn.lock': '# yarn lockfile v1\n\n\nb@./packages/x:\n  version "1.0.0"\n\nr@^1.2.3:\n  version "1.2.3"\n',
          'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { '': { dependencies: { b: './packages/x' } }, 'node_modules/r': { version: '1.2.3', resolved: 'https://registry.npmjs.org/r/-/r-1.2.3.tgz' } } }),
        }),
      ).toEqual([])
    })

    it('the grammar: what each spec names here (null: not a local spec)', () => {
      expect(
        ['../x', './x', '.', '/opt/x', '~/x', 'C:/x', 'file:../x', 'link:../x', 'portal:../x', 'exec:../g.js', 'git+file:///opt/r#abc', '^1.2.3', 'npm:a@1', 'github:o/r', 'workspace:*', 'latest', 'git+ssh://h/r', '~1.2.3', 'x/y'].map((s) => shape.localPath(s)),
      ).toEqual(['../x', './x', '.', '/opt/x', '~/x', 'C:/x', '../x', '../x', '../x', '../g.js', '///opt/r', null, null, null, null, null, null, null, null])
    })
  })
})

describe("round 14, B: pnpm's deep links", () => {
  const STORE = 'node_modules/.pnpm/dep@file+vendor+dep/node_modules'
  /** As pnpm 10 lays it out: root depends on `dep: file:./vendor/dep` (copied into .pnpm), and dep
   *  gets `helper` through a link pnpm made in .pnpm, to `helperAt` (from the top). The install on
   *  the target makes the same layout. `inside`: helper is `packages/helper`, in the tree. */
  const deepLink = (how: 'packageExtensions' | 'workspace-overrides', inside: boolean) => {
    const helperAt = inside ? 'packages/helper' : '../helper'
    const linkText = `../../../../${helperAt}`
    const install = `mkdir -p ${STORE}/dep && cp vendor/dep/index.mjs vendor/dep/package.json ${STORE}/dep/ && ln -s ${linkText} ${STORE}/helper && ln -s .pnpm/dep@file+vendor+dep/node_modules/dep node_modules/dep`
    const dir = freshRemote({ opts: { install } }, outsideRoot())
    if (inside) for (const [f, b] of Object.entries(pkgFiles('helper', 'old'))) put(join(dir, 'packages', 'helper', f), b)
    else {
      for (const [f, b] of Object.entries(pkgFiles('helper', 'new'))) put(join(dirname(dir), 'helper', f), b)
      for (const [f, b] of Object.entries(pkgFiles('helper', 'old'))) put(join(dir, 'target-beside', 'helper', f), b)
    }
    put(join(dir, 'vendor', 'dep', 'package.json'), JSON.stringify({ name: 'dep', version: '1.0.0', type: 'module', main: 'index.mjs', dependencies: { helper: '^1.0.0' } }))
    put(join(dir, 'vendor', 'dep', 'index.mjs'), `export { FLAG } from 'helper'\n`)
    // the local install, as pnpm made it
    mkdirSync(join(dir, STORE, 'dep'), { recursive: true })
    for (const f of ['index.mjs', 'package.json']) writeFileSync(join(dir, STORE, 'dep', f), readFileSync(join(dir, 'vendor', 'dep', f)))
    symlinkSync(linkText, join(dir, STORE, 'helper'))
    symlinkSync('.pnpm/dep@file+vendor+dep/node_modules/dep', join(dir, 'node_modules', 'dep'))
    const spec = inside ? 'link:./packages/helper' : 'link:../helper'
    const lockSpec = `link:${helperAt}`
    setDeps(dir, { dependencies: { dep: 'file:./vendor/dep' }, ...(how === 'packageExtensions' ? { pnpm: { packageExtensions: { dep: { dependencies: { helper: spec } } } } } : {}) })
    if (how === 'workspace-overrides') put(join(dir, 'pnpm-workspace.yaml'), `overrides:\n  helper: ${spec}\n`)
    put(
      join(dir, 'pnpm-lock.yaml'),
      `lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\n${how === 'packageExtensions' ? '' : `overrides:\n  helper: ${lockSpec}\n\n`}importers:\n\n  .:\n    dependencies:\n      dep:\n        specifier: file:./vendor/dep\n        version: file:vendor/dep\n\npackages:\n\n  dep@file:vendor/dep:\n    resolution: {directory: vendor/dep, type: directory}\n\nsnapshots:\n\n  dep@file:vendor/dep:\n    dependencies:\n      helper: ${lockSpec}\n`,
    )
    put(join(dir, 'tests', 'f.test.mjs'), flagTest('dep'))
    commit(dir, 'a deep link')
    return dir
  }

  it('`link:../helper` through package.json `pnpm.packageExtensions` (lockfile sent): RED here; the run stays here, naming helper', async () => {
    const dir = deepLink('packageExtensions', false)
    const here = await runRemote(dir, { args: ['f.test'], env: { DVITEST_LOCAL: '1' } })
    expect(here.code, here.output).toBe(1)
    const away = await runRemote(dir, { args: ['f.test'] })
    keptHere(away, new RegExp(`${STAYS}[^\\n]*: helper \\(link:\\.\\./helper, (package\\.json|pnpm-lock\\.yaml)\\)\\. `))
  })

  it('`link:../helper` through pnpm-workspace.yaml `overrides` (lockfile sent): the run stays here, naming helper', async () => {
    const dir = deepLink('workspace-overrides', false)
    const away = await runRemote(dir, { args: ['f.test'] })
    keptHere(away, new RegExp(`${STAYS}[^\\n]*: helper \\(link:\\.\\./helper, (pnpm-workspace\\.yaml|pnpm-lock\\.yaml)\\)\\. `))
  })

  it('CONTROL: the same trees with every deep link inside the tree: the run goes, green', async () => {
    for (const how of ['packageExtensions', 'workspace-overrides'] as const) {
      const away = await runRemote(deepLink(how, true), { args: ['f.test'] })
      wentAway(away)
      expect(away.code, away.output).toBe(0)
    }
  })

  describe('each place (unit)', () => {
    const tree = (files: Record<string, string>) => {
      const top = join(tempDir(), 'top')
      for (const [f, b] of Object.entries(files)) put(join(top, f), b)
      return shape.declaredPackages(top, Object.keys(files)).map((d) => `${d.name} (${d.spec}, ${d.file})`)
    }
    const lock = (body: string) => ({ 'pnpm-lock.yaml': `lockfileVersion: '9.0'\n\n${body}` })

    it('a snapshot dependency `link:../x`: named', () => {
      expect(tree(lock("snapshots:\n\n  dep@1.0.0:\n    dependencies:\n      x: link:../x\n"))).toEqual(['x (link:../x, pnpm-lock.yaml)'])
    })
    it('a v6 package dependency `link:../x` (quoted): named', () => {
      expect(tree(lock("packages:\n\n  /dep@1.0.0:\n    dependencies:\n      x: 'link:../x'\n"))).toEqual(['x (link:../x, pnpm-lock.yaml)'])
    })
    it('`overrides: x: link:../x`: named', () => {
      expect(tree(lock('overrides:\n  x: link:../x\n'))).toEqual(['x (link:../x, pnpm-lock.yaml)'])
    })
    it("an importer's `version: link:../x` (the root importer): named", () => {
      expect(tree(lock('importers:\n\n  .:\n    dependencies:\n      x:\n        specifier: ^1.0.0\n        version: link:../x\n'))).toEqual(['x (link:../x, pnpm-lock.yaml)'])
    })
    it("an importer's value is read from THAT importer's folder: `packages/a` with `link:../../../x` named; CONTROL: `link:../b` (packages/b, outside if read from the lockfile's folder) not", () => {
      expect(tree(lock('importers:\n\n  packages/a:\n    dependencies:\n      x:\n        specifier: link:../../../x\n        version: link:../../../x\n'))).toEqual(['x (link:../../../x, pnpm-lock.yaml)'])
      expect(tree({ ...lock('importers:\n\n  packages/a:\n    dependencies:\n      b:\n        specifier: link:../b\n        version: link:../b\n'), 'packages/b/package.json': '{}' })).toEqual([])
    })
    it('a package key alone, `\'@s/x@file:../x(p@1)\':` (scoped, a peer suffix) and `y@link:../y:`: each named with its spec', () => {
      expect(tree(lock("packages:\n\n  '@s/x@file:../x(p@1)':\n    engines: {node: '>=18'}\n\n  y@link:../y:\n    engines: {node: '>=18'}\n"))).toEqual(['@s/x (file:../x, pnpm-lock.yaml)', 'y (link:../y, pnpm-lock.yaml)'])
    })
    it('a local tarball resolution `{tarball: file:../x.tgz}`: named', () => {
      expect(tree(lock('packages:\n\n  x@file:../x.tgz:\n    resolution: {integrity: sha512-abc, tarball: file:../x.tgz}\n'))[0]).toMatch(/^x \(file:\.\.\/x\.tgz, pnpm-lock\.yaml\)$/)
    })
    it('pnpm-workspace.yaml `overrides` and `packageExtensions`, package.json `pnpm.packageExtensions` (no lockfile sent): each named', () => {
      expect(tree({ 'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\noverrides:\n  x: link:../x\n" })).toEqual(['x (link:../x, pnpm-workspace.yaml)'])
      expect(tree({ 'pnpm-workspace.yaml': 'packageExtensions:\n  dep:\n    dependencies:\n      y: "file:../y"\n' })).toEqual(['y (file:../y, pnpm-workspace.yaml)'])
      expect(tree({ 'package.json': JSON.stringify({ pnpm: { packageExtensions: { dep: { dependencies: { z: 'link:../z' } } } } }) })).toEqual(['z (link:../z, package.json)'])
    })
    it('CONTROLS: every link:/file: inside the tree; a v6 `/dep@1.0.0` value; a version; a workspace glob `packages/*` inside (one outside is named since round 18) and settings in pnpm-workspace.yaml: none named', () => {
      expect(
        tree({
          ...lock(
            'overrides:\n  x: link:packages/x\n\nimporters:\n\n  .:\n    dependencies:\n      dep:\n        specifier: file:./vendor/dep\n        version: file:vendor/dep\n      a:\n        specifier: ^1.0.0\n        version: /a@1.0.0\n\npackages:\n\n  dep@file:vendor/dep:\n    resolution: {directory: vendor/dep, type: directory}\n\nsnapshots:\n\n  dep@file:vendor/dep:\n    dependencies:\n      x: link:packages/x\n',
          ),
          'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\nstoreDir: ../store\noverrides:\n  x: link:./packages/x\n",
          'packages/x/package.json': '{}',
          'vendor/dep/package.json': '{}',
        }),
      ).toEqual([])
    })
  })
})
