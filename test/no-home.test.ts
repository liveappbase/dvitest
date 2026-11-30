// Pins THE QUEUE WITH NO HOME (round 7, P2-1). With no HOME and a uid with no passwd entry,
// `os.homedir()` throws (ERR_SYSTEM_ERROR, uv_os_homedir ENOENT). A queue folder that is given
// (the `queue.dir` option, or DVITEST_QUEUE_DIR) does not need a home, so the queue works: a
// refusing policy writes one `refused: true` row into it, and an admitting 12-file run holds
// slot-0. With no folder given the settings do not throw either: the queue is off with the "no
// HOME and no DVITEST_QUEUE_DIR" reason, the run says it was bypassed, and a refusing policy still
// refuses it (no row: there is no folder). CONTROL: with HOME the queue lives under it, as before.
// A nested run under the fast lane keeps its cap when the queue is off this way (round 7, P3-1).
// The throw is injected by mocking node:os's homedir for this file, and a cell checks the
// injection itself. The same, in a real vitest run: a preload makes homedir throw and removes HOME
// in the fixture run. That cell runs on Linux only, with XDG_DATA_HOME set: vitest 5.1 itself
// calls homedir() at startup for its API token folder, except on Linux when XDG_DATA_HOME is set,
// so elsewhere the run would end in vitest before any plugin hook.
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
const { homedir } = await import('node:os')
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

/** A run whose queue folder comes from the option (`option`), from DVITEST_QUEUE_DIR (`env`), or
 *  is not given at all (`none`). */
function make(policy: () => 'admit' | { refuse: string }, from: 'option' | 'env' | 'none') {
  const dir = tempDir()
  if (from === 'env') process.env.DVITEST_QUEUE_DIR = dir
  const lines: string[] = []
  let calls = 0
  const queue = from === 'option' ? { dir, budget: 1, pollMs: 50 } : { budget: 1, pollMs: 50 }
  const run = new QueueRun({ config: { watch: false } }, { queue, policy: () => { calls++; return policy() } }, {
    tracker: { started: 0 },
    globalSetupRan: () => false,
    out: (l) => lines.push(l),
  })
  runs.push(run)
  return { run, dir, lines, calls: () => calls }
}

const NO_PLACE = /no HOME and no DVITEST_QUEUE_DIR/

describe('no HOME and os.homedir() throws: queueConfig', () => {
  it('the injection: os.homedir() throws in this file', () => {
    expect(() => homedir()).toThrow(/uv_os_homedir/)
  })

  it('a queue folder given as the option is used: no throw, enabled', () => {
    const c = queueConfig({ dir: '/q' }, {})
    expect(c).toMatchObject({ enabled: true, offReason: null, dir: '/q' })
  })

  it('a queue folder given as DVITEST_QUEUE_DIR is used: no throw, enabled', () => {
    const c = queueConfig({}, { DVITEST_QUEUE_DIR: '/q' })
    expect(c).toMatchObject({ enabled: true, offReason: null, dir: '/q' })
  })

  it('no folder given: no throw; the queue is off and says why', () => {
    const c = queueConfig({}, {})
    expect(c.enabled).toBe(false)
    expect(c.offReason).toMatch(NO_PLACE)
  })

  it('CONTROL: with HOME the folder is under it, as before', () => {
    expect(queueConfig({}, { HOME: '/h' })).toMatchObject({ enabled: true, dir: join('/h', '.dvitest', 'queue') })
  })
})

describe('no HOME and os.homedir() throws: a queue folder that is given is used', () => {
  for (const from of ['option', 'env'] as const) {
    it(`(${from}) a refusing policy refuses the run and writes ONE refused row into that folder`, async () => {
      const h = make(() => ({ refuse: 'not now' }), from)
      await expect(h.run.onTestRunStart(spec(12))).rejects.toThrow('this run is refused — not now')
      expect(h.calls()).toBe(1)
      expect(readAdmits(h.dir, 0)).toEqual([expect.objectContaining({ refused: true, refusal: 'not now', specs: 12 })])
      expect(probe(slotFile(h.dir, 'slot-0'))).not.toBe('held')
    })

    it(`(${from}) CONTROL: an admitting 12-file run holds slot-0, with no line`, async () => {
      const h = make(() => 'admit', from)
      await h.run.onTestRunStart(spec(12))
      expect(h.calls()).toBe(1)
      expect(probe(slotFile(h.dir, 'slot-0'))).toBe('held')
      expect(h.lines).toEqual([])
    })
  }
})

describe('no HOME, os.homedir() throws, and no queue folder is given: the queue is off', () => {
  it('a refusing policy still refuses the run; there is no folder, so no row', async () => {
    const h = make(() => ({ refuse: 'not now' }), 'none')
    await expect(h.run.onTestRunStart(spec(12))).rejects.toThrow('this run is refused — not now')
    expect(h.calls()).toBe(1)
    expect(readAdmits(h.dir, 0)).toEqual([])
  })

  it('CONTROL: an admitting policy: the run goes on and says it was bypassed, in one line', async () => {
    const h = make(() => 'admit', 'none')
    await h.run.onTestRunStart(spec(12))
    expect(h.calls()).toBe(1)
    expect(h.lines).toHaveLength(1)
    expect(h.lines[0]).toMatch(/admission bypassed \(no HOME and no DVITEST_QUEUE_DIR.*\) — running unqueued/)
    expect(probe(slotFile(h.dir, 'slot-0'))).not.toBe('held')
  })
})

describe('no HOME, os.homedir() throws, no queue folder: a nested run under the fast lane is still capped', () => {
  for (const [marker, max] of [['fast', 2], ['normal', 8]] as const) {
    it(`DVITEST_QUEUE_HELD=${marker}: a nested 12-file run of maxWorkers 8 gets ${max}${marker === 'normal' ? ' (CONTROL)' : ''}`, async () => {
      process.env.DVITEST_QUEUE_HELD = marker
      const h = make(() => 'admit', 'none')
      const project = { config: { maxWorkers: 8 } }
      await h.run.onTestRunStart(Array.from({ length: 12 }, (_, i) => ({ moduleId: `/x/f${i}.test.mjs`, project })) as never[])
      expect(project.config.maxWorkers).toBe(max)
    })
  }
})

describe('CONTROL: HOME set, no queue folder given: the queue lives under HOME, as before', () => {
  it('a refusing policy writes one refused row under HOME; an admitting 12-file run holds slot-0 there', async () => {
    const home = tempDir()
    process.env.HOME = home
    const q = join(home, '.dvitest', 'queue')
    const r = make(() => ({ refuse: 'not now' }), 'none')
    await expect(r.run.onTestRunStart(spec(12))).rejects.toThrow('this run is refused — not now')
    expect(readAdmits(q, 0)).toEqual([expect.objectContaining({ refused: true, refusal: 'not now' })])
    const a = make(() => 'admit', 'none')
    await a.run.onTestRunStart(spec(12))
    expect(probe(slotFile(q, 'slot-0'))).toBe('held')
    expect(a.lines).toEqual([])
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

  // `given`: the fixture names its queue folder in DVITEST_QUEUE_DIR; `none`: it names none
  const dirEnv = (from: 'given' | 'none'): Record<string, string> => (from === 'none' ? { DVITEST_QUEUE_DIR: '' } : {})

  it('a queue folder is given: a refusing policy refuses the run (non-zero exit, no test module loaded) and journals it', async () => {
    const dir = freshQueueFixture({ opts: { queue: { budget: 1 } }, seam: true })
    const r = await runFixture(dir, { env: env(dir, 'refuse-all') })
    expect(r.code, r.output).not.toBe(0)
    expect(r.code).not.toBeNull()
    expect(r.output).toContain('this run is refused — every run goes to CI')
    expect(loaded(dir), 'no test module loaded').toEqual([])
    expect(r.admits).toEqual([expect.objectContaining({ refused: true, refusal: 'every run goes to CI' })])
  }, 120_000)

  it('CONTROL: a queue folder is given: an admitting policy: the run is queued, passes, and is journaled, with no line', async () => {
    const dir = freshQueueFixture({ opts: { queue: { budget: 1 } }, seam: true })
    const r = await runFixture(dir, { args: ['two/'], env: env(dir, 'admit') })
    expect(r.code, r.output).toBe(0)
    expect(r.output).not.toMatch(/queue unavailable|admission bypassed/)
    expect(r.admits).toEqual([expect.objectContaining({ specs: 2 })])
    expect(r.admits[0].refused).toBeUndefined()
    expect(loaded(dir)).toHaveLength(2)
  }, 120_000)

  it('no queue folder is given: a refusing policy still refuses the run: non-zero exit, no test module loaded', async () => {
    const dir = freshQueueFixture({ opts: { queue: { budget: 1 } }, seam: true })
    const r = await runFixture(dir, { env: { ...env(dir, 'refuse-all'), ...dirEnv('none') } })
    expect(r.code, r.output).not.toBe(0)
    expect(r.code).not.toBeNull()
    expect(r.output).toContain('this run is refused — every run goes to CI')
    expect(loaded(dir), 'no test module loaded').toEqual([])
  }, 120_000)

  it('CONTROL: no queue folder is given: an admitting policy: the run goes on unqueued, passes, and says it was bypassed in one line', async () => {
    const dir = freshQueueFixture({ opts: { queue: { budget: 1 } }, seam: true })
    const r = await runFixture(dir, { args: ['two/'], env: { ...env(dir, 'admit'), ...dirEnv('none') } })
    expect(r.code, r.output).toBe(0)
    expect(r.output.match(/admission bypassed \(no HOME and no DVITEST_QUEUE_DIR.*\) — running unqueued/g), 'one line').toHaveLength(1)
    expect(loaded(dir)).toHaveLength(2)
  }, 120_000)
})
