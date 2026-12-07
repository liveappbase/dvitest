// Pins the run rules of a run's size, and the journal, in real vitest runs of the basic fixture
// (3 test files) sent to a fake target on this machine (local-transport.mjs):
// - maxFiles counts the GLOBBED specs: ONE folder filter that globs 3 specs, with maxFiles 2 ->
//   here, no transport call; a `-t` pattern with no file filter -> here; CONTROL: maxFiles 3 with the
//   same folder filter, and no maxFiles, -> the target.
// - THE JOURNAL says why a run that could have gone stayed (`stayedHere`): maxFiles, paused, local
//   slot free; CONTROL: a remote run's row has no `stayedHere`, and records its wait on the target
//   (`targetWaitS`).
// - wouldGo counts the run's files: a whole-suite auto run in a multi-project config whose targets
//   take fewer files prints no "only some project configs" line; CONTROL: targets that take the
//   run print it.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { cleanupFixtures } from './support/fixture.js'
import { killChildren } from './support/queue.js'
import { freshRemote, git, runRemote } from './support/remote.js'

afterEach(killChildren)
afterAll(cleanupFixtures)

const GOES = ['probe t1', 'run t1']

describe('maxFiles counts the globbed specs, not the filters', () => {
  it('one folder filter that globs 3 specs, maxFiles 2 -> here, one line, no transport call', async () => {
    const dir = freshRemote({ target: { maxFiles: 2 } })
    const r = await runRemote(dir, { args: ['tests/'] })
    expect(r.calls, r.output).toEqual([])
    expect(r.output).toMatch(/dvitest: this run stays here — the run has 3 test files, and target "t1" takes 1 to 2/)
    expect(r.admits).toMatchObject([{ stayedHere: 'maxFiles', specs: 3 }])
  })
  it('a -t pattern with no file filter -> here', async () => {
    const dir = freshRemote({ target: { maxFiles: 2 } })
    const r = await runRemote(dir, { args: ['-t', 'passes'] })
    expect(r.calls, r.output).toEqual([])
  })
  it('CONTROL: maxFiles 3, the same folder filter -> the target', async () => {
    const dir = freshRemote({ target: { maxFiles: 3 } })
    const r = await runRemote(dir, { args: ['tests/'] })
    expect(r.calls, r.output).toEqual(GOES)
  })
  it('CONTROL: no maxFiles, a -t pattern -> the target', async () => {
    const dir = freshRemote()
    const r = await runRemote(dir, { args: ['-t', 'passes'] })
    expect(r.calls, r.output).toEqual(GOES)
  })
})

describe('the journal says why an auto run stayed, and how long a remote run waited there', () => {
  const GREEN = ['tests/b.test.mjs', 'tests/c.test.mjs']
  it('auto, maxFiles 1, 2 files -> stayedHere "maxFiles", quietly', async () => {
    const dir = freshRemote({ opts: { route: 'auto' }, target: { maxFiles: 1 } })
    const r = await runRemote(dir, { args: GREEN, env: { DVITEST_TARGET: undefined } })
    expect(r.code, r.output).toBe(0)
    expect(r.calls).toEqual([])
    expect(r.output).not.toMatch(/stays here/)
    expect(r.admits).toMatchObject([{ stayedHere: 'maxFiles' }])
  })
  it('auto, a paused target -> stayedHere "paused"', async () => {
    const dir = freshRemote({ opts: { route: 'auto' }, target: { paused: true } })
    const r = await runRemote(dir, { args: GREEN, env: { DVITEST_TARGET: undefined } })
    expect(r.admits).toMatchObject([{ stayedHere: 'paused' }])
  })
  it('auto, a free local slot -> stayedHere "local slot free"', async () => {
    const dir = freshRemote({ opts: { route: 'auto' } })
    const r = await runRemote(dir, { args: GREEN, env: { DVITEST_TARGET: undefined } })
    expect(r.calls).toEqual([])
    expect(r.admits).toMatchObject([{ stayedHere: 'local slot free' }])
  })
  it('CONTROL: a remote run: no stayedHere, and its wait on the target', async () => {
    const dir = freshRemote()
    const r = await runRemote(dir, { args: GREEN })
    expect(r.calls, r.output).toEqual(GOES)
    expect(r.admits).toHaveLength(1)
    expect(r.admits[0].stayedHere).toBeUndefined()
    expect(typeof r.admits[0].targetWaitS, JSON.stringify(r.admits[0])).toBe('number')
    expect(r.admits[0].targetWaitS).toBeLessThanOrEqual(r.admits[0].resultS)
  })
})

describe('wouldGo counts the run: a run no target takes says nothing of mixed configs', () => {
  const MIXED = /the targets are set in only some project configs/
  const put = (f: string, text: string) => {
    mkdirSync(dirname(f), { recursive: true })
    writeFileSync(f, text)
  }
  /** a: dvitest(), b: dvitest({ route: 'auto', targets: [t1 with maxFiles] }): a project-based tree. */
  const monorepo = (maxFiles: number) => {
    const dir = freshRemote()
    const cfg = join(dir, 'vitest.config.mjs')
    const tline = readFileSync(cfg, 'utf8').split('\n').find((l) => l.startsWith('const t = '))!
    writeFileSync(cfg, "import { defineConfig } from 'vitest/config'\nexport default defineConfig({ test: { projects: ['packages/*'] } })\n")
    const plugins: Record<string, string> = { a: 'witnessPlugin({})', b: `witnessPlugin({ route: 'auto', targets: [{ ...t('t1'), maxFiles: ${maxFiles} }] })` }
    for (const [p, plugin] of Object.entries(plugins)) {
      put(
        join(dir, 'packages', p, 'vitest.config.mjs'),
        `import { defineConfig } from 'vitest/config'\nimport { witnessPlugin } from 'dvt-harness/witness.mjs'\nimport { localTransport } from 'dvt-harness/local-transport.mjs'\n${tline}\nexport default defineConfig({ plugins: [${plugin}], test: { name: '${p}', include: ['*.test.mjs'] } })\n`,
      )
      put(join(dir, 'packages', p, `${p}.test.mjs`), "import { it } from 'vitest'\nit('ok', () => {})\n")
    }
    git(dir, 'add', '.')
    git(dir, 'commit', '-q', '-m', 'projects')
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    return dir
  }
  it('the whole suite (2 files), targets that take 1: no line', async () => {
    const r = await runRemote(monorepo(1), { env: { DVITEST_TARGET: undefined } })
    expect(r.calls).toEqual([])
    expect(r.output).not.toMatch(MIXED)
  })
  it('CONTROL: targets that take 2: the line', async () => {
    const r = await runRemote(monorepo(2), { env: { DVITEST_TARGET: undefined } })
    expect(r.calls).toEqual([])
    expect(r.output).toMatch(MIXED)
  })
})
