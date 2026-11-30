// Pins THE POLICY RUNS FIRST also when the queue's settings cannot be read (round 6, the older
// P2). With no HOME and a uid with no passwd entry, `os.homedir()` throws (ERR_SYSTEM_ERROR,
// uv_os_homedir ENOENT), so queueConfig throws. The policy must still run before that: a refusing
// policy refuses the run; an admitting policy lets it go on unqueued, with one line. A refusal
// cannot be journaled then (there is no queue folder to write to). The throw is injected by
// mocking node:os's homedir for this file, and the cell checks the injection itself first. The
// same, in a real vitest run: a preload makes homedir throw and removes HOME in the fixture run.
// That cell runs on Linux only, with XDG_DATA_HOME set: vitest 5.1 itself calls homedir() at
// startup for its API token folder, except on Linux when XDG_DATA_HOME is set, so elsewhere the
// run would end in vitest before any plugin hook.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>()
  const homedir = () => {
    throw Object.assign(new Error('A system error occurred: uv_os_homedir returned ENOENT (no such file or directory)'), { code: 'ERR_SYSTEM_ERROR' })
  }
  return { ...os, homedir, default: { ...os, homedir } }
})

const { QueueRun } = await import('../src/plugin.js')
const { queueConfig, readAdmits } = await import('../src/queue/index.js')
const { cleanupFixtures, freshQueueFixture, REPO, runFixture, tempDir } = await import('./support/fixture.js')
const { readFileSync } = await import('node:fs')
const { join } = await import('node:path')
const { pathToFileURL } = await import('node:url')
const { probe, slotFile } = await import('./support/queue.js')

const ENV = ['HOME', 'DVITEST_QUEUE_DIR', 'DVITEST_QUEUE_HELD', 'DVITEST_CHILD'] as const
let saved: Record<string, string | undefined> = {}
const runs: InstanceType<typeof QueueRun>[] = []
beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]))
  for (const k of ENV) delete process.env[k]
})
afterEach(() => {
  for (const r of runs.splice(0)) r.close()
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  cleanupFixtures()
})

const spec = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ moduleId: `/x/f${i}.test.mjs`, project: { config: { maxWorkers: 4 } } })) as never[]

function make(policy: () => 'admit' | { refuse: string }) {
  const dir = tempDir()
  const lines: string[] = []
  let calls = 0
  const run = new QueueRun({ config: { watch: false } }, { queue: { dir, budget: 1, pollMs: 50 }, policy: () => { calls++; return policy() } }, {
    tracker: { started: 0 },
    globalSetupRan: () => false,
    out: (l) => lines.push(l),
  })
  runs.push(run)
  return { run, dir, lines, calls: () => calls }
}

describe('no HOME and os.homedir() throws: the policy still runs first', () => {
  it('the injection: queueConfig throws with no HOME; CONTROL: with HOME it does not', () => {
    expect(() => queueConfig({}, {})).toThrow(/uv_os_homedir/)
    expect(() => queueConfig({ dir: '/q' }, {}), 'a given dir does not avoid it').toThrow(/uv_os_homedir/)
    expect(queueConfig({}, { HOME: '/h' }).enabled).toBe(true)
  })

  it('a refusing policy refuses the run: it throws, the policy ran once, no slot is held, nothing is journaled', async () => {
    const h = make(() => ({ refuse: 'not now' }))
    await expect(h.run.onTestRunStart(spec(12))).rejects.toThrow('this run is refused — not now')
    expect(h.calls()).toBe(1)
    expect(probe(slotFile(h.dir, 'slot-0'))).not.toBe('held')
    expect(readAdmits(h.dir, 0), 'no queue folder to journal in').toEqual([])
  })

  it('CONTROL: an admitting policy lets the run go on unqueued, with one line', async () => {
    const h = make(() => 'admit')
    await h.run.onTestRunStart(spec(12))
    expect(h.calls()).toBe(1)
    expect(h.lines).toHaveLength(1)
    expect(h.lines[0]).toMatch(/queue unavailable \(.*uv_os_homedir.*\) — running unqueued/)
    expect(probe(slotFile(h.dir, 'slot-0'))).not.toBe('held')
  })
})

describe.runIf(process.platform === 'linux')('the same in a real vitest run (a preload removes HOME and makes homedir throw)', () => {
  const PRELOAD = pathToFileURL(join(REPO, 'test', 'support', 'no-home.mjs')).href
  const loaded = (dir: string) => {
    try {
      return readFileSync(join(dir, 'loaded.log'), 'utf8').trim().split('\n').filter(Boolean)
    } catch {
      return []
    }
  }
  const env = (dir: string, policy: string) => ({ NODE_OPTIONS: `--import=${PRELOAD}`, XDG_DATA_HOME: join(dir, 'data'), DVT_POLICY: policy, DVT_LOADED: join(dir, 'loaded.log') })

  it('a refusing policy refuses the run: non-zero exit, no test module loaded', async () => {
    const dir = freshQueueFixture({ opts: { queue: { budget: 1 } }, seam: true })
    const r = await runFixture(dir, { env: env(dir, 'refuse-all') })
    expect(r.code, r.output).not.toBe(0)
    expect(r.code).not.toBeNull()
    expect(r.output).toContain('this run is refused — every run goes to CI')
    expect(loaded(dir), 'no test module loaded').toEqual([])
  }, 120_000)

  it('CONTROL: an admitting policy: the run goes on unqueued, passes, and says so in one line', async () => {
    const dir = freshQueueFixture({ opts: { queue: { budget: 1 } }, seam: true })
    const r = await runFixture(dir, { args: ['two/'], env: env(dir, 'admit') })
    expect(r.code, r.output).toBe(0)
    expect(r.output.match(/queue unavailable \(.*uv_os_homedir.*\) — running unqueued/g), 'one line').toHaveLength(1)
    expect(loaded(dir)).toHaveLength(2)
  }, 120_000)
})
