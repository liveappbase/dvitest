// Pins REVIEW ROUND 16 of remote runs: THE LOCKFILE IS REQUIRED. Rounds 13 to 15 each found another way
// to declare a package from a folder outside the tree that the manifest readers missed, and every one
// needs a run with no lockfile sent: when a lockfile is sent, the package manager has already written
// each local package in its own form, which the lockfile readers name. So a sent manifest
// (package.json, package.yaml, package.json5, none under node_modules) that declares a dependency
// keeps the run here unless a lockfile this module reads (pnpm-lock.yaml, package-lock.json,
// npm-shrinkwrap.json, yarn.lock) is sent in its folder or a folder above it in the tree
// (`unlockedManifests`). Real vitest runs of the basic fixture sent to the fake target
// (test/support/local-transport.mjs), and unit cells. Each failure cell has its control.
// - A, ROUND 15'S THREE TREES, as a real pnpm 10 offline install laid them out (a copy deep in
//   `.pnpm`, the top link into it): `workspace:../helper` (injected), package.yaml with
//   `file:../helper`, a catalog's bare `../helper` (injected). With NO lockfile sent, each is RED here
//   and stays here, naming the manifest and the missing lockfile; with the lockfile pnpm wrote, each
//   stays here naming `helper` from pnpm-lock.yaml. CONTROLS (go, green): registry dependencies and
//   their lockfile; a manifest with no dependency field and no lockfile; a workspace whose packages
//   share one root lockfile.
// - B, THE RULE (unit): package.yaml and package.json5 count as manifests; bun.lock alone does not
//   satisfy it (the line names it as not read); a lockfile in a folder above, inside the tree, does.
// - C, THE YARN 1 READER: yarn 1 reads a spec that is no range and names a folder with a
//   package.json as an implicit `file:` (`x/../../helper`), and its lockfile keeps the spec as
//   written: named when that path leaves the tree. CONTROLS: such a path inside, a range, a tag.
import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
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
const setPkg = (dir: string, extra: Record<string, unknown>) => {
  const p = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...p, ...extra }, null, 2))
}
const NO_LOCK = 'this run stays here — a manifest declares a dependency, and no lockfile this module reads was sent for it'
const DECLARED = 'this run stays here — a dependency is declared on a folder outside the tree'

// the lockfiles pnpm 10.34.9 wrote for these trees (offline install, `helper` next to the tree)
const LOCK_HEAD = "lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\n"
const LOCK_TAIL = '\npackages:\n\n  helper@file:../helper:\n    resolution: {directory: ../helper, type: directory}\n\nsnapshots:\n\n  helper@file:../helper: {}\n'
const INJECTED = '    dependenciesMeta:\n      helper:\n        injected: true\n'
const importer = (specifier: string) => `importers:\n\n  .:\n    dependencies:\n      helper:\n        specifier: ${specifier}\n        version: file:../helper\n`

describe("round 16, A: round 15's three trees (a whole run)", () => {
  const STORE = 'node_modules/.pnpm/helper@file+..+helper/node_modules'
  /** `helper` exports FLAG 'new' next to the tree (and in the local install, a copy deep in .pnpm),
   *  'old' next to the target's run folder; the install on the target makes the same layout from its
   *  own `../helper`. `declare(dir)` writes the declaration pnpm reads; `lock`, the lockfile pnpm wrote. */
  const tree = (declare: (dir: string) => void, lock?: string) => {
    const install = `mkdir -p ${STORE}/helper && cp ../helper/index.mjs ../helper/package.json ${STORE}/helper/ && ln -s .pnpm/helper@file+..+helper/node_modules/helper node_modules/helper`
    const dir = freshRemote({ opts: { install } }, outsideRoot())
    const files = (flag: string) => ({ 'package.json': JSON.stringify({ name: 'helper', version: '1.0.0', type: 'module', main: 'index.mjs' }), 'index.mjs': `export const FLAG = '${flag}'\n` })
    for (const [f, b] of Object.entries(files('new'))) put(join(dirname(dir), 'helper', f), b)
    for (const [f, b] of Object.entries(files('old'))) put(join(dir, 'target-root', 'helper', f), b)
    mkdirSync(join(dir, STORE, 'helper'), { recursive: true })
    cpSync(join(dirname(dir), 'helper'), join(dir, STORE, 'helper'), { recursive: true })
    symlinkSync('.pnpm/helper@file+..+helper/node_modules/helper', join(dir, 'node_modules', 'helper'))
    declare(dir)
    if (lock !== undefined) put(join(dir, 'pnpm-lock.yaml'), lock)
    put(join(dir, 'tests', 'f.test.mjs'), "import { it, expect } from 'vitest'\nimport { FLAG } from 'helper'\nit('flag is old', () => { expect(FLAG).toBe('old') })\n")
    commit(dir, 'declared')
    return dir
  }
  const trees: [string, string, (dir: string) => void, string][] = [
    ['`workspace:../helper`, injected', 'package.json', (d) => setPkg(d, { dependencies: { helper: 'workspace:../helper' }, dependenciesMeta: { helper: { injected: true } } }), `${LOCK_HEAD}${importer('workspace:../helper')}${INJECTED}${LOCK_TAIL}`],
    ['package.yaml with `file:../helper`', 'package.yaml', (d) => put(join(d, 'package.yaml'), 'name: top\nversion: 1.0.0\ndependencies:\n  helper: file:../helper\n'), `${LOCK_HEAD}${importer('file:../helper')}${LOCK_TAIL}`],
    [
      "a pnpm-workspace.yaml catalog's bare `../helper`, injected",
      'package.json',
      (d) => {
        setPkg(d, { dependencies: { helper: 'catalog:' }, dependenciesMeta: { helper: { injected: true } } })
        put(join(d, 'pnpm-workspace.yaml'), "packages: ['.']\ncatalog:\n  helper: ../helper\n")
      },
      `${LOCK_HEAD}catalogs:\n  default:\n    helper:\n      specifier: ../helper\n      version: 1.0.0\n\n${importer("'catalog:'")}${INJECTED}${LOCK_TAIL}`,
    ],
  ]

  it.each(trees)('%s, NO lockfile sent: RED here; the run stays here, naming %s and the missing lockfile', async (_what, manifest, declare) => {
    const dir = tree(declare)
    const here = await runRemote(dir, { args: ['f.test'], env: { DVITEST_LOCAL: '1' } })
    expect(here.code, here.output).toBe(1)
    const away = await runRemote(dir, { args: ['f.test'] })
    keptHere(away, new RegExp(`${NO_LOCK}[^\\n]*: ${manifest.replace('.', '\\.')} \\(no lockfile sent\\)\\. Send its lockfile, or run here\\.`))
    expect(away.code, away.output).toBe(1)
  })

  it.each(trees)('%s, WITH the lockfile pnpm wrote: the run stays here, naming helper from pnpm-lock.yaml', async (_what, _manifest, declare, lock) => {
    const away = await runRemote(tree(declare, lock), { args: ['f.test'] })
    keptHere(away, new RegExp(`${DECLARED}[^\\n]*: helper \\(file:\\.\\./helper, pnpm-lock\\.yaml\\)\\. `))
  })

  it('CONTROL: registry dependencies and their lockfile: the run goes, green', async () => {
    const dir = freshRemote({}, outsideRoot())
    setPkg(dir, { dependencies: { 'left-pad': '^1.3.0' } })
    put(
      join(dir, 'pnpm-lock.yaml'),
      `${LOCK_HEAD}importers:\n\n  .:\n    dependencies:\n      left-pad:\n        specifier: ^1.3.0\n        version: 1.3.0\n\npackages:\n\n  left-pad@1.3.0:\n    resolution: {integrity: sha512-XI5MPzVNApjAyhQzphX8BkmKsKUxD4LdyK24iZeQEOAlz/Fs+e1bTQz1eu8lPEf5ptXkd5bNCdK5FzWTMN2whQ==}\n\nsnapshots:\n\n  left-pad@1.3.0: {}\n`,
    )
    commit(dir, 'registry dependencies')
    const away = await runRemote(dir, { args: ['b.test'] })
    wentAway(away)
    expect(away.code, away.output).toBe(0)
  })

  it('CONTROL: a manifest with no dependency field and no lockfile: the run goes, green', async () => {
    const dir = freshRemote({}, outsideRoot())
    setPkg(dir, { scripts: { test: 'vitest' }, dependencies: {} })
    commit(dir, 'no dependencies')
    const away = await runRemote(dir, { args: ['b.test'] })
    wentAway(away)
    expect(away.code, away.output).toBe(0)
  })

  it('CONTROL: a workspace whose packages share ONE root lockfile: the run goes, green', async () => {
    const dir = freshRemote({}, outsideRoot())
    setPkg(dir, { private: true })
    put(join(dir, 'pnpm-workspace.yaml'), "packages: ['packages/*']\n")
    put(join(dir, 'packages', 'a', 'package.json'), JSON.stringify({ name: 'a', version: '1.0.0', dependencies: { b: 'workspace:*' } }))
    put(join(dir, 'packages', 'b', 'package.json'), JSON.stringify({ name: 'b', version: '1.0.0' }))
    put(join(dir, 'pnpm-lock.yaml'), `${LOCK_HEAD}importers:\n\n  .: {}\n\n  packages/a:\n    dependencies:\n      b:\n        specifier: workspace:*\n        version: link:../b\n\n  packages/b: {}\n`)
    commit(dir, 'a workspace')
    const away = await runRemote(dir, { args: ['b.test'] })
    wentAway(away)
    expect(away.code, away.output).toBe(0)
  })
})

describe('round 16, B: the rule (unit)', () => {
  const unlocked = (files: Record<string, string>) => {
    const top = join(tempDir(), 'top')
    for (const [f, b] of Object.entries(files)) put(join(top, f), b)
    return shape.unlockedManifests(top, Object.keys(files)).map((u) => `${u.manifest}${u.unread.length > 0 ? ` [${u.unread.join(', ')}]` : ''}`)
  }
  const deps = JSON.stringify({ name: 'top', dependencies: { r: '^1.0.0' } })

  it('package.yaml and package.json5 are manifests: with a dependency and no lockfile, each is named', () => {
    expect(unlocked({ 'package.yaml': 'name: top\ndependencies:\n  r: ^1.0.0\n' })).toEqual(['package.yaml'])
    expect(unlocked({ 'package.json5': "{name: 'top', devDependencies: {r: '^1.0.0'}}\n" })).toEqual(['package.json5'])
    expect(unlocked({ 'sub/package.json': JSON.stringify({ peerDependencies: { r: '*' } }) })).toEqual(['sub/package.json'])
    expect(unlocked({ 'package.json': JSON.stringify({ optionalDependencies: { r: '*' } }) })).toEqual(['package.json'])
  })

  it('a lockfile this module does not read (bun.lock, bun.lockb) does not satisfy it: named, with that lockfile', () => {
    expect(unlocked({ 'package.json': deps, 'bun.lock': '{}\n' })).toEqual(['package.json [bun.lock]'])
    expect(unlocked({ 'package.json': deps, 'bun.lockb': 'x' })).toEqual(['package.json [bun.lockb]'])
  })

  it('a lockfile it reads, in the folder or a folder above it inside the tree, satisfies it: none named', () => {
    // a yarn 1 lockfile must also hold each dependency of the root and its members (round 18)
    const body = (lock: string) => (lock === 'yarn.lock' ? '# yarn lockfile v1\n\n\nr@^1.0.0:\n  version "1.0.0"\n' : '')
    for (const lock of ['pnpm-lock.yaml', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock']) {
      expect(unlocked({ 'package.json': deps, [lock]: body(lock) }), lock).toEqual([])
      expect(unlocked({ 'packages/a/package.json': deps, [lock]: body(lock) }), lock).toEqual([])
    }
    expect(unlocked({ 'package.yaml': 'dependencies:\n  r: ^1.0.0\n', 'pnpm-lock.yaml': '' })).toEqual([])
  })

  it('CONTROLS: a lockfile in a folder BELOW or BESIDE does not satisfy it; a manifest under node_modules, one with no dependency field, or an empty one, is not named', () => {
    expect(unlocked({ 'package.json': deps, 'packages/a/pnpm-lock.yaml': '' })).toEqual(['package.json'])
    expect(unlocked({ 'a/package.json': deps, 'b/yarn.lock': '' })).toEqual(['a/package.json'])
    expect(unlocked({ 'node_modules/x/package.json': deps, 'package.json': JSON.stringify({ name: 'top', scripts: { t: 'x' }, dependencies: {}, devDependencies: {} }) })).toEqual([])
    expect(unlocked({ 'package.yaml': 'name: top\nversion: 1.0.0\n', 'package.json5': "{name: 'top'}\n" })).toEqual([])
  })

  it('the line names the manifest, that no lockfile was sent, and a lockfile it does not read', () => {
    const base: shape.ShapeFacts = { history: null, nested: [], filters: [], top: '/w/top', specs: [], sent: [], links: new Map(), configs: [], packages: [], declared: [], code: [], unlocked: [], ownAllowOnly: [], ssh: [], selection: null, folders: { content: [], queue: null } }
    expect(shape.supportedShape(base)).toBeNull()
    const f = shape.supportedShape({ ...base, unlocked: [{ manifest: 'package.yaml', unread: [] }, { manifest: 'a/package.json', unread: ['bun.lock'] }] })
    expect(f?.item).toBe('packages')
    expect(f?.line).toMatch(/: package\.yaml \(no lockfile sent\), a\/package\.json \(no lockfile sent; bun\.lock is not read\)\. Send its lockfile, or run here\.$/)
    expect(f?.journal).toBe('no lockfile: package.yaml, a/package.json')
  })
})

describe('round 16, C: the yarn 1 reader reads an implicit folder spec', () => {
  const named = (files: Record<string, string>) => {
    const top = join(tempDir(), 'top')
    for (const [f, b] of Object.entries(files)) put(join(top, f), b)
    return shape.declaredPackages(top, Object.keys(files)).map((d) => `${d.name} (${d.spec}, ${d.file})`)
  }
  const y1 = (keys: string) => `# yarn lockfile v1\n\n\n${keys}\n  version "1.0.0"\n`

  it('`helper@x/../../helper:` (as yarn 1.22 wrote it for `"helper": "x/../../helper"`): named', () => {
    expect(named({ 'yarn.lock': y1('helper@x/../../helper:') })).toEqual(['helper (x/../../helper, yarn.lock)'])
  })

  it('CONTROLS: `helper@x/helper` (inside), a range `^1.2.3`, a tag `latest`, `github:o/r`: none named', () => {
    expect(named({ 'yarn.lock': `${y1('helper@x/helper:')}\n${y1('r@^1.2.3, r@>=1.0.0 <2:')}\n${y1('t@latest:')}\n${y1('g@github:o/r:')}` })).toEqual([])
  })
})
