// Pins `dvitest run`, the second way in (cells 6 and 6b). On a config that says nothing about
// the pool, `pool: 'forks'`, `pool: 'threads'` and a projects config, `dvitest run` runs every
// file in a dvitest worker whose inner worker is the configured one, and gives the same
// JSON report and exit code as `vitest run` with the default pool. Its argument handling
// (--pool, a file:line filter, --exclude) and its exit (ctx.exit(), with a handle left open
// in the main process) match `vitest run` with the same arguments.
import { afterAll, describe, expect, it } from 'vitest'
import { cleanupFixtures, freshFixture, runFixture, type ConfigSpec, type RunResult } from './support/fixture.js'

afterAll(cleanupFixtures)

function expectEqual(def: RunResult, dv: RunResult) {
  expect(def.timedOut, 'vitest run finished').toBe(false)
  expect(dv.timedOut, 'dvitest run finished').toBe(false)
  expect(def.json, 'vitest run wrote a JSON report').not.toBeNull()
  expect(dv.json).toEqual(def.json)
  expect(dv.code).toBe(def.code)
}

function expectWorkers(dv: RunResult, files: number, worker: 'forks' | 'threads') {
  expect(dv.setupFiles.length).toBe(files)
  for (const s of dv.setupFiles) {
    expect(s.pool).toBe('dvitest')
    expect(s.thread).toBe(worker === 'threads')
    expect(s.childProcess).toBe(worker === 'forks')
  }
}

const SHAPES: { name: string; spec: ConfigSpec; worker: 'forks' | 'threads' }[] = [
  { name: 'a config that says nothing about the pool', spec: {}, worker: 'forks' },
  { name: "pool: 'forks'", spec: { pool: 'forks' }, worker: 'forks' },
  { name: "pool: 'threads'", spec: { pool: 'threads' }, worker: 'threads' },
  { name: 'a projects config', spec: { projects: true }, worker: 'forks' },
]

describe('cell 6: dvitest run', () => {
  for (const { name, spec, worker } of SHAPES) {
    it(`${name}: dvitest workers (${worker} inside), same JSON and exit code as vitest run`, async () => {
      const def = await runFixture(freshFixture(spec), { cli: 'vitest' })
      const counted = await runFixture(freshFixture(spec), { cli: 'dvitest-witness' })
      const shipped = await runFixture(freshFixture(spec), { cli: 'dvitest' })
      expect(counted.poolCalls, 'createPoolWorker calls').toBeGreaterThanOrEqual(1)
      for (const dv of [counted, shipped]) {
        expectEqual(def, dv)
        expectWorkers(dv, 3, worker)
      }
      // CONTROL: plain vitest run did not use dvitest
      for (const s of def.setupFiles) expect(s.pool).toBe(worker)
    })
  }
})

describe('cell 6b: dvitest run arguments', () => {
  it('--pool threads: a threads worker, still named dvitest; same as vitest run --pool threads', async () => {
    const def = await runFixture(freshFixture(), { cli: 'vitest', args: ['--pool', 'threads'] })
    const dv = await runFixture(freshFixture(), { cli: 'dvitest-witness', args: ['--pool', 'threads'] })
    expectEqual(def, dv)
    expect(dv.poolCalls).toBeGreaterThanOrEqual(1)
    expectWorkers(dv, 3, 'threads')
  })

  it('--pool threads over a config that says forks', async () => {
    const def = await runFixture(freshFixture({ pool: 'forks' }), { cli: 'vitest', args: ['--pool', 'threads'] })
    const dv = await runFixture(freshFixture({ pool: 'forks' }), { cli: 'dvitest', args: ['--pool', 'threads'] })
    expectEqual(def, dv)
    expectWorkers(dv, 3, 'threads')
  })

  it('CONTROL: without --pool the worker is forks', async () => {
    const dv = await runFixture(freshFixture(), { cli: 'dvitest' })
    expectWorkers(dv, 3, 'forks')
  })

  it('a file:line filter: same as vitest run; CONTROL: it ran fewer tests than the full run', async () => {
    const args = ['tests/a.test.mjs:4']
    const def = await runFixture(freshFixture(), { cli: 'vitest', args })
    const dv = await runFixture(freshFixture(), { cli: 'dvitest', args })
    expectEqual(def, dv)
    expectWorkers(dv, 1, 'forks')
    const passed = (r: RunResult) =>
      r.raw.testResults.flatMap((f: { assertionResults: { status: string }[] }) => f.assertionResults).filter((a: { status: string }) => a.status === 'passed').length
    expect(passed(dv)).toBe(1)
    const full = await runFixture(freshFixture(), { cli: 'dvitest' })
    expect(passed(full)).toBeGreaterThan(1)
  })

  it('--exclude adds to the config\'s own exclude, as in vitest run: only a.test.mjs runs', async () => {
    // the config excludes b; the CLI excludes c. vitest's CLI turns --exclude into an extra
    // exclude (normalizeCliOptions); taken as a plain option it would REPLACE the config's.
    const spec: ConfigSpec = { test: { exclude: ['tests/b.test.mjs'] } }
    const args = ['--exclude', 'tests/c.test.mjs']
    const def = await runFixture(freshFixture(spec), { cli: 'vitest', args })
    const dv = await runFixture(freshFixture(spec), { cli: 'dvitest', args })
    expectEqual(def, dv)
    const names = (r: RunResult) => r.raw.testResults.map((f: { name: string }) => f.name.split('/').pop()).sort()
    expect(names(def)).toEqual(['a.test.mjs'])
    expect(names(dv)).toEqual(['a.test.mjs'])
  })

  for (const [label, extra, message] of [
    ['an unknown option', ['--bogus'], 'Unknown option `--bogus`'],
    ['a misspelt option', ['--reporters=junit'], 'Unknown option `--reporters`'],
  ] as const) {
    it(`${label} is refused like vitest run refuses it: exit 1, the message, no run`, async () => {
      const def = await runFixture(freshFixture(), { cli: 'vitest', args: [...extra] })
      const dv = await runFixture(freshFixture(), { cli: 'dvitest', args: [...extra] })
      for (const r of [def, dv]) {
        expect(r.code).toBe(1)
        expect(r.output).toContain(message)
        expect(r.raw, 'no JSON report').toBeNull()
        expect(r.globalSetup).toBe(0)
        expect(r.setupFiles.length).toBe(0)
      }
    })
  }

  it('--help prints help, exits 0 and starts no run, like vitest run --help', async () => {
    const def = await runFixture(freshFixture(), { cli: 'vitest', args: ['--help'] })
    const dv = await runFixture(freshFixture(), { cli: 'dvitest', args: ['--help'] })
    for (const r of [def, dv]) {
      expect(r.code).toBe(0)
      expect(r.output).toContain('--pool')
      expect(r.raw, 'no JSON report').toBeNull()
      expect(r.globalSetup).toBe(0)
      expect(r.setupFiles.length).toBe(0)
    }
  })

  it('CONTROL: the same arguments without the bad option do start a run', async () => {
    const dv = await runFixture(freshFixture(), { cli: 'dvitest' })
    expect(dv.raw).not.toBeNull()
    expect(dv.globalSetup).toBe(1)
  })

  it('a handle left open in the main process: the run exits as vitest run does', async () => {
    const spec: ConfigSpec = { test: { teardownTimeout: 1000 } }
    const env = { DVT_OPEN_HANDLE: '1' }
    const def = await runFixture(freshFixture(spec), { cli: 'vitest', env, timeoutMs: 30_000 })
    const dv = await runFixture(freshFixture(spec), { cli: 'dvitest', env, timeoutMs: 30_000 })
    expectEqual(def, dv)
    expect(def.output).toContain('close timed out')
    expect(dv.output).toContain('close timed out')
  })

  it('a config that already sets pool: dvitest() runs as it is, as vitest run runs it', async () => {
    const def = await runFixture(freshFixture({ dvitest: {} }), { cli: 'vitest' })
    const dv = await runFixture(freshFixture({ dvitest: {} }), { cli: 'dvitest' })
    expectEqual(def, dv)
    expect(dv.poolCalls).toBeGreaterThanOrEqual(1)
    expectWorkers(dv, 3, 'forks')
  })

  it('--pool vmThreads is refused before any run, with the reason', async () => {
    const dv = await runFixture(freshFixture(), { cli: 'dvitest', args: ['--pool', 'vmThreads'] })
    expect(dv.code).toBe(1)
    expect(dv.output).toContain('vmThreads')
    expect(dv.output).toContain('pool name')
    expect(dv.raw).toBeNull()
    expect(dv.globalSetup).toBe(0)
  })

  it('a missing subcommand is refused with usage and exit code 2', async () => {
    const { spawnSync } = await import('node:child_process')
    const { commandFor } = await import('./support/fixture.js')
    const r = spawnSync(process.execPath, [commandFor('dvitest'), 'watch'], { encoding: 'utf8' })
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('usage: dvitest run')
  })
})
