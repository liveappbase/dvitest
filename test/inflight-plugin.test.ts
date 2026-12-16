// Pins the remote runs in flight through real vitest runs of the basic fixture, sent to a FAKE
// target on this machine (test/support/local-transport.mjs, which records what `listInFlight`
// lists in the named queue folders when its run starts):
// - a run whose plugin option names queue folder X is listed under its target when X is asked, and
//   NOT when the folder the run would use without the option is asked;
// - the queue off (a relative `queue.dir`): no `remote/` folder anywhere, neither in DVITEST_QUEUE_DIR
//   nor in HOME's default queue folder; CONTROL: the same run with the queue on lists the attempt;
// - THE FILE NEVER CHANGES A RUN: `remote/` a regular file in the queue folder, the run is still
//   merged from the target, with the same exit code, transport calls, report and journal row as
//   the normal path; CONTROL: the normal path lists the attempt.
// Needs a build (`npm run build`): the fixture runs dist/.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cleanupFixtures, tempDir } from './support/fixture.js'
import { freshRemote, runRemote } from './support/remote.js'
import { tidyQueueDir } from './support/tidy.js'

const made: string[] = []
afterAll(() => {
  for (const d of made.splice(0).toReversed()) tidyQueueDir(d, ['remote'])
})
afterAll(cleanupFixtures)

const GREEN = ['tests/b.test.mjs', 'tests/c.test.mjs']
const seenIn = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
const queue = (): string => {
  const q = tempDir()
  made.push(q)
  return q
}

describe('the queue folder the run uses is the one that lists it', () => {
  it('queue.dir X: listed under t1 when X is asked, not when the default folder is asked', async () => {
    const x = queue()
    const dir = freshRemote({ opts: { queue: { dir: x } } })
    const out = join(dir, 'out.inflight')
    const r = await runRemote(dir, { args: GREEN, env: { DVT_FAKE_INFLIGHT: JSON.stringify({ out, dirs: { x, dflt: join(dir, 'queue') } }) } })
    expect(r.code, r.output).toBe(0)
    expect(r.calls).toEqual(['probe t1', 'run t1'])
    expect(seenIn(out)).toEqual([
      {
        x: { runs: [{ runId: expect.any(String), target: 't1', since: expect.any(Number), files: 2, tree: basename(dir) }], unreadable: 0 },
        dflt: { runs: [], unreadable: 0 },
      },
    ])
  })
})

describe('the queue off', () => {
  it('a relative queue.dir: no remote/ folder in DVITEST_QUEUE_DIR or in HOME; CONTROL: the queue on lists the attempt', async () => {
    const x = queue()
    const home = queue()
    const homeQueue = join(home, '.dvitest', 'queue')
    mkdirSync(homeQueue, { recursive: true })
    made.push(join(home, '.dvitest'), homeQueue)
    const runWith = async (queueOpt: string) => {
      const dir = freshRemote({ opts: { queue: { dir: queueOpt } } })
      const out = join(dir, 'out.inflight')
      const r = await runRemote(dir, { args: GREEN, env: { HOME: home, DVITEST_QUEUE_DIR: x, DVT_FAKE_INFLIGHT: JSON.stringify({ out, dirs: { x, home: homeQueue } }) } })
      return { r, seen: seenIn(out) }
    }
    const off = await runWith('relative/q')
    expect(off.r.code, off.r.output).toBe(0)
    expect(off.r.calls, 'the run still went to the target').toEqual(['probe t1', 'run t1'])
    expect(off.seen).toEqual([{ x: { runs: [], unreadable: 0 }, home: { runs: [], unreadable: 0 } }])
    expect(existsSync(join(x, 'remote')), 'no remote/ in DVITEST_QUEUE_DIR').toBe(false)
    expect(existsSync(join(homeQueue, 'remote')), "no remote/ in HOME's queue folder").toBe(false)
    const on = await runWith(x)
    expect(on.r.code, on.r.output).toBe(0)
    expect(on.seen, 'CONTROL: the queue on lists the attempt').toEqual([{ x: { runs: [expect.objectContaining({ target: 't1', files: 2 })], unreadable: 0 }, home: { runs: [], unreadable: 0 } }])
  })
})

describe('the file never changes a run', () => {
  const stable = (row: Record<string, unknown>) => ({
    keys: Object.keys(row).toSorted(),
    remote: row.remote,
    specs: row.specs,
    bypassed: row.bypassed,
    slot: row.slot,
    kind: row.kind,
  })

  it('`remote/` a regular file: the same exit code, calls, report and journal row as the normal path, which lists the attempt', async () => {
    const broken = queue()
    writeFileSync(join(broken, 'remote'), 'in the way\n')
    const normal = queue()
    const runIn = async (q: string) => {
      const dir = freshRemote()
      const out = join(dir, 'out.inflight')
      const r = await runRemote(dir, { args: GREEN, env: { DVITEST_QUEUE_DIR: q, DVT_FAKE_INFLIGHT: JSON.stringify({ out, dirs: { q } }) } })
      return { r, seen: seenIn(out) }
    }
    const got = await runIn(broken)
    const control = await runIn(normal)
    expect(control.r.code, control.r.output).toBe(0)
    expect(control.seen, 'CONTROL: the normal path lists the attempt').toEqual([{ q: { runs: [expect.objectContaining({ target: 't1', files: 2 })], unreadable: 0 } }])
    expect(got.seen, 'the broken folder lists nothing and says it could not read').toEqual([{ q: { runs: [], unreadable: 1 } }])
    expect(got.r.code, got.r.output).toBe(control.r.code)
    expect(got.r.calls).toEqual(control.r.calls)
    expect(got.r.json).toEqual(control.r.json)
    expect(got.r.admits).toHaveLength(1)
    expect(control.r.admits).toHaveLength(1)
    expect(stable(got.r.admits[0])).toEqual(stable(control.r.admits[0]))
    expect(got.r.admits[0]).toMatchObject({ remote: 't1', specs: 2 })
    expect(got.r.output).not.toMatch(/remote\b.*(EEXIST|ENOTDIR)/)
  })
})
