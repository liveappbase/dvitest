// Pins `dvitest run` on projects that have their OWN config files (cell 6c, review round 1):
// vitest gives such a project only the CLI options, never the root's viteOverrides. On the
// `multi` fixture (packages/a sets no pool, packages/b sets pool: 'threads', plus one inline
// project), every file runs in a dvitest worker whose inner worker is the one `vitest run`
// with the same arguments uses for that file, and the JSON report and exit code are equal.
import { afterAll, describe, expect, it } from 'vitest'
import { cleanupFixtures, freshMulti, runFixture, type RunResult } from './support/fixture.js'

afterAll(cleanupFixtures)

const kind = (s: { thread: boolean; childProcess: boolean }) => (s.thread ? 'thread' : s.childProcess ? 'process' : 'other')

/** project:file -> worker kind, from the setupFile records. */
function workers(r: RunResult): Record<string, string> {
  return Object.fromEntries(r.setupFiles.map((s) => [`${s.project}:${s.file}`, kind(s)]))
}

async function compare(args: string[]) {
  const def = await runFixture(freshMulti(), { cli: 'vitest', args })
  const dv = await runFixture(freshMulti(), { cli: 'dvitest-witness', args })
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
