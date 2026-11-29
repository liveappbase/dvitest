// Pins `dvitest run` on projects that have their OWN config files (cell 6c, review round 1):
// vitest gives such a project only the CLI options, never the root's viteOverrides. On the
// `multi` fixture (packages/a sets no pool, packages/b sets pool: 'threads', plus one inline
// project), every file runs in a dvitest worker whose inner worker is the one `vitest run`
// with the same arguments uses for that file, and the JSON report and exit code are equal.
import { afterAll, describe, expect, it } from 'vitest'
import { cleanupFixtures, freshMulti, runFixture, type MultiRoot, type RunResult } from './support/fixture.js'

afterAll(cleanupFixtures)

const kind = (s: { thread: boolean; childProcess: boolean }) => (s.thread ? 'thread' : s.childProcess ? 'process' : 'other')

/** project:file -> worker kind, from the setupFile records. */
function workers(r: RunResult): Record<string, string> {
  return Object.fromEntries(r.setupFiles.map((s) => [`${s.project}:${s.file}`, kind(s)]))
}

async function compare(args: string[], root: MultiRoot = {}) {
  const def = await runFixture(freshMulti(root), { cli: 'vitest', args })
  const dv = await runFixture(freshMulti(root), { cli: 'dvitest-witness', args })
  expect(def.timedOut).toBe(false)
  expect(dv.timedOut).toBe(false)
  expect(def.json, 'vitest run wrote a JSON report').not.toBeNull()
  expect(def.setupFiles.length, 'three files, one per project').toBe(3)
  expect(dv.json).toEqual(def.json)
  expect(dv.code).toBe(def.code)
  expect(workers(dv)).toEqual(workers(def))
  expect(dv.poolCalls).toBeGreaterThanOrEqual(3)
  const pools = Object.fromEntries(dv.setupFiles.map((s) => [s.project, s.pool]))
  expect(pools).toEqual({ a: 'dvitest', b: 'dvitest', inline: 'dvitest' })
  return { def, dv }
}

describe('cell 6c: dvitest run on projects with their own config files', () => {
  it('no --pool: every project runs in dvitest, b keeps its threads worker', async () => {
    const { def } = await compare([])
    // CONTROL: the fixture really mixes worker kinds
    expect(workers(def)).toEqual({ 'a:a.test.mjs': 'process', 'b:b.test.mjs': 'thread', 'inline:i.test.mjs': 'process' })
  })

  it('--pool threads: the same worker kind per file as vitest run --pool threads', async () => {
    const { def } = await compare(['--pool', 'threads'])
    expect(new Set(Object.values(workers(def)))).toEqual(new Set(['thread']))
  })

  it('--pool forks: the same worker kind per file as vitest run --pool forks (b too)', async () => {
    const { def } = await compare(['--pool', 'forks'])
    expect(new Set(Object.values(workers(def)))).toEqual(new Set(['process']))
  })
})

// Review round 2: the README's monorepo setup, a ROOT `pool: dvitest()` (inherited by the
// inline project) next to projects with their own config files that set no dvitest pool.
describe('cell 6d: dvitest run when the root config already sets pool: dvitest()', () => {
  for (const [worker, inlineKind] of [['forks', 'process'], ['threads', 'thread']] as const) {
    it(`root dvitest({ worker: "${worker}" }): inline keeps its ${worker} worker, a and b keep theirs`, async () => {
      const { def } = await compare([], { rootPool: { dvitest: { worker } } })
      // CONTROL: under vitest run the inline project already runs in dvitest, a and b do not
      const pools = Object.fromEntries(def.setupFiles.map((s) => [s.project, s.pool]))
      expect(pools).toEqual({ a: 'forks', b: 'threads', inline: 'dvitest' })
      expect(workers(def)).toEqual({ 'a:a.test.mjs': 'process', 'b:b.test.mjs': 'thread', 'inline:i.test.mjs': inlineKind })
    })
  }

  it('CONTROL: a root pool object NOT named dvitest is still refused, before any run', async () => {
    const def = await runFixture(freshMulti({ rootPool: 'other' }), { cli: 'vitest' })
    expect(def.raw, 'vitest run itself runs this config').not.toBeNull()
    const dv = await runFixture(freshMulti({ rootPool: 'other' }), { cli: 'dvitest' })
    expect(dv.code).toBe(1)
    expect(dv.output).toContain('custom pool "other"')
    expect(dv.raw).toBeNull()
    expect(dv.setupFiles.length).toBe(0)
  })
})

// Review round 2, P3: a project a plugin adds DURING the run (injectTestProjects) is not in
// the config read before the run, so dvitest run does not know its pool. It must fail loudly,
// naming the project, never run it silently in a guessed worker.
describe('cell 6e: a project added by a plugin during the run', () => {
  it('dvitest run fails and names the project; it does not run it in a guessed worker', async () => {
    const def = await runFixture(freshMulti({ injectThreadsProject: true }), { cli: 'vitest' })
    // CONTROL: vitest run runs the injected project, in its threads worker
    const injected = def.setupFiles.filter((s) => s.project === 'injected')
    expect(injected.map(kind)).toEqual(['thread'])
    const dv = await runFixture(freshMulti({ injectThreadsProject: true }), { cli: 'dvitest' })
    expect(dv.code).toBe(1)
    expect(dv.output).toContain('project "injected"')
    expect(dv.setupFiles.filter((s) => s.project === 'injected')).toEqual([])
  })

  it('CONTROL: with --pool the injected project runs in that worker, as under vitest run --pool', async () => {
    const def = await runFixture(freshMulti({ injectThreadsProject: true }), { cli: 'vitest', args: ['--pool', 'forks'] })
    const dv = await runFixture(freshMulti({ injectThreadsProject: true }), { cli: 'dvitest', args: ['--pool', 'forks'] })
    expect(dv.json).toEqual(def.json)
    expect(dv.code).toBe(def.code)
    expect(workers(dv)).toEqual(workers(def))
    expect(dv.setupFiles.find((s) => s.project === 'injected')?.pool).toBe('dvitest')
  })
})
