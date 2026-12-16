// Pins the remote runs in flight (`listInFlight`, queue/inflight.ts) at function level, with fake
// transports that look at the queue folder while they run:
// - a live remote attempt is listed under its target, with its run id and file count (CONTROL);
// - the first target silent (or not ready), the run moves: only the second target is listed;
// - a dead attempt (its file's lock free) is not listed, and the next attempt sweeps its file; a
//   live one is never swept;
// - a file whose lock is held and whose text cannot be read is counted as unreadable, never absent;
// - THE FILE NEVER CHANGES A RUN: `remote/` a regular file, the outcome is the same as with no
//   file; CONTROL: the normal path lists the attempt.
// - CTRL-C WHILE THE FILE IS MADE (it is imported at the point of use, so that takes a turn): the
//   run ends `stopped`, the transport is never called, and the ticket is left once. CONTROL: no
//   Ctrl-C, the transport runs once and the ticket is left once.
// - I1 (step 4) a live attempt names its TREE (a folder name, from the run's input); I2 a label whose
//   tree has a `/`, is not a string, or is longer than 255 characters loses the tree and keeps the
//   attempt. CONTROL: the live-attempt cell above (no tree given: none listed).
import { existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { listInFlight, tryKernelLock, type LockAnswer } from '../src/queue/index.js'
import { remoteRun, type RemoteDeps, type RemoteInput } from '../src/remote/run.js'
import type { Target, Transport, TransportRun } from '../src/remote/types.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'
import { NO_MODULES, BLOB, tarOf } from './support/tar.js'
import { tidyQueueDir } from './support/tidy.js'

const made: string[] = []
const held: Extract<LockAnswer, { kind: 'held' }>[] = []
afterEach(() => {
  for (const h of held.splice(0)) h.release()
})
afterAll(() => {
  for (const d of made.splice(0)) tidyQueueDir(d, ['remote'])
})
afterAll(cleanupFixtures)

const queue = (): string => {
  const q = tempDir()
  made.push(q)
  return q
}

const A: Target = { name: 'a', transport: 'rtest', host: 'h-a' }
const B: Target = { name: 'b', transport: 'rtest', host: 'h-b' }
const VERSION = '5.1.2'
const intact = () => tarOf({ [BLOB]: JSON.stringify([['1', '2', '3', null, 1, '4'], VERSION, [], [], {}]), rc: '0\n', top: '/target/top', modules: NO_MODULES })

type Part = 'ok' | 'no-answer' | 'not-ready'
type Seen = { target: string; list: ReturnType<typeof listInFlight> }

/** A fake transport that plays a part per target and, in each run, looks at `look` folders. */
function fake(parts: Record<string, Part>, look: string[], seen: Seen[], result: Buffer, during?: (r: TransportRun) => void): Transport {
  return {
    name: 'fake',
    async probe(t, o) {
      if (parts[t.name] === 'no-answer') await new Promise<void>((resolve) => setTimeout(resolve, o.answerMs * 4))
    },
    async run(r: TransportRun) {
      for (const d of look) seen.push({ target: r.target.name, list: listInFlight(d) })
      during?.(r)
      if (parts[r.target.name] === 'not-ready') return { code: 125, stdout: Buffer.alloc(0) }
      r.onStderr(Buffer.from(`dvitest: started ${r.run}\n`))
      return { code: 0, stdout: result }
    },
  }
}

function input(targets: Target[], queueDir: string | null): RemoteInput {
  return {
    opts: { targets, health: { answerMs: 100, parkMs: 60_000 } },
    targets,
    top: '/local/top',
    cwd: '/local/top',
    run: 'r1',
    script: () => 'true',
    expected: [],
    history: null,
    gitDir: () => '/g',
    localVersion: VERSION,
    into: tempDir(),
    send: { dir: '/local/stage', files: [] },
    queueDir,
  }
}

const rdeps = (t: Transport): RemoteDeps => ({
  out: () => {},
  stderr: () => {},
  transportFor: () => t,
  isParked: () => false,
  park: () => {},
  now: () => 1000,
  signal: new AbortController().signal,
  ask: async () => ({ fields: {} }),
})

const remoteFiles = (q: string): string[] => (existsSync(join(q, 'remote')) ? readdirSync(join(q, 'remote')) : [])

describe('a live remote attempt is listed under its target', () => {
  it('CONTROL: while the transport runs, the run is listed under its target; after, nothing is', async () => {
    const q = queue()
    const seen: Seen[] = []
    const r = await remoteRun(input([A], q), rdeps(fake({ a: 'ok' }, [q], seen, intact())))
    expect(r.kind).toBe('merged')
    expect(seen).toEqual([{ target: 'a', list: { runs: [{ runId: 'r1', target: 'a', since: 1000, files: 0 }], unreadable: 0 } }])
    expect(listInFlight(q)).toEqual({ runs: [], unreadable: 0 })
    expect(remoteFiles(q), 'the attempt removed its file').toEqual([])
  })
})

describe('the run moves to the next target', () => {
  for (const part of ['no-answer', 'not-ready'] as const) {
    it(`target a ${part}: while b runs, only b is listed`, async () => {
      const q = queue()
      const seen: Seen[] = []
      const r = await remoteRun(input([A, B], q), rdeps(fake({ a: part, b: 'ok' }, [q], seen, intact())))
      expect(r).toMatchObject({ kind: 'merged', target: 'b' })
      const during = seen.filter((s) => s.target === 'b')
      expect(during).toEqual([{ target: 'b', list: { runs: [{ runId: 'r1', target: 'b', since: 1000, files: 0 }], unreadable: 0 } }])
      expect(remoteFiles(q)).toEqual([])
    })
  }
})

describe('a dead attempt', () => {
  it('its file with a free lock is not listed, and the next attempt sweeps it; a live one is never swept', async () => {
    const q = queue()
    mkdirSync(join(q, 'remote'))
    const label = (runId: string, target: string) => `${JSON.stringify({ runId, target, since: 5, files: 3 })}\n`
    const deadFile = join(q, 'remote', 'r0.a.json')
    const liveFile = join(q, 'remote', 'r9.a.json')
    writeFileSync(deadFile, label('r0', 'a'))
    writeFileSync(liveFile, label('r9', 'a'))
    const live = tryKernelLock(liveFile, { create: false })
    expect(live.kind).toBe('held')
    held.push(live as Extract<LockAnswer, { kind: 'held' }>)
    // the dead file is there, or the sweep below measures nothing
    expect(remoteFiles(q).toSorted()).toEqual(['r0.a.json', 'r9.a.json'])
    expect(listInFlight(q)).toEqual({ runs: [{ runId: 'r9', target: 'a', since: 5, files: 3 }], unreadable: 0 })
    const seen: Seen[] = []
    let during: string[] = []
    await remoteRun(input([A], q), rdeps(fake({ a: 'ok' }, [q], seen, intact(), () => (during = remoteFiles(q).toSorted()))))
    expect(during, 'the dead file is swept when the attempt starts; the live one stays').toEqual(['r1.a.json', 'r9.a.json'])
    expect(remoteFiles(q)).toEqual(['r9.a.json'])
    held.splice(0).forEach((h) => h.release())
    unlinkSync(liveFile)
  })
})

describe('an unreadable file', () => {
  it('a held file whose text is not a label is counted, never absent', () => {
    const q = queue()
    mkdirSync(join(q, 'remote'))
    const f = join(q, 'remote', 'r2.a.json')
    writeFileSync(f, 'not json')
    const h = tryKernelLock(f, { create: false })
    expect(h.kind).toBe('held')
    held.push(h as Extract<LockAnswer, { kind: 'held' }>)
    expect(listInFlight(q)).toEqual({ runs: [], unreadable: 1 })
    held.splice(0).forEach((x) => x.release())
    unlinkSync(f)
  })

  it('`remote` that is not a folder is counted as unreadable', () => {
    const q = queue()
    writeFileSync(join(q, 'remote'), 'x')
    expect(listInFlight(q)).toEqual({ runs: [], unreadable: 1 })
  })

  it('CONTROL: no `remote` folder at all is nobody in flight', () => {
    expect(listInFlight(queue())).toEqual({ runs: [], unreadable: 0 })
  })
})

describe('the file never changes a run', () => {
  it('`remote/` a regular file: the outcome is the same as with no file', async () => {
    const q = queue()
    writeFileSync(join(q, 'remote'), 'in the way\n')
    const seen: Seen[] = []
    const lines: string[] = []
    const got = await remoteRun(input([A, B], q), { ...rdeps(fake({ a: 'ok', b: 'ok' }, [q], seen, intact())), out: (l) => lines.push(l) })
    const none = await remoteRun(input([A, B], null), rdeps(fake({ a: 'ok', b: 'ok' }, [], [], intact())))
    const strip = (o: typeof got) => ({ ...o, blobDir: undefined })
    expect(strip(got)).toEqual(strip(none))
    expect(got).toMatchObject({ kind: 'merged', target: 'a', rc: 0 })
    expect(lines).toEqual([])
  })

  it('CONTROL: the normal path lists the attempt', async () => {
    const q = queue()
    const seen: Seen[] = []
    await remoteRun(input([A, B], q), rdeps(fake({ a: 'ok', b: 'ok' }, [q], seen, intact())))
    expect(seen.map((s) => s.list.runs.map((x) => x.target))).toEqual([['a']])
  })
})

describe('Ctrl-C while the in-flight file is made', () => {
  const counted = () => {
    const n = { runs: 0, leaves: 0 }
    const tr: Transport = {
      name: 'fake',
      async probe() {},
      async run(r: TransportRun) {
        n.runs++
        r.onStderr(Buffer.from(`dvitest: started ${r.run}\n`))
        return { code: 0, stdout: intact() }
      },
    }
    return { n, tr }
  }
  it('the run ends stopped, the transport is never called, and the ticket is left once', async () => {
    const { n, tr } = counted()
    const ctl = new AbortController()
    const d: RemoteDeps = {
      ...rdeps(tr),
      signal: ctl.signal,
      inFlight: async () => {
        ctl.abort()
        return { leave: () => void n.leaves++ }
      },
    }
    const r = await remoteRun(input([A], queue()), d)
    expect(r).toMatchObject({ kind: 'stopped', target: 'a' })
    expect(n.runs, 'no transport call').toBe(0)
    expect(n.leaves).toBe(1)
  })
  it('CONTROL: no Ctrl-C: the transport runs once and the ticket is left once', async () => {
    const { n, tr } = counted()
    const d: RemoteDeps = { ...rdeps(tr), inFlight: async () => ({ leave: () => void n.leaves++ }) }
    const r = await remoteRun(input([A], queue()), d)
    expect(r).toMatchObject({ kind: 'merged', target: 'a' })
    expect(n.runs).toBe(1)
    expect(n.leaves).toBe(1)
  })
})

describe('I1/I2: the tree of an attempt in flight', () => {
  it('I1: a live attempt lists the tree it was given', async () => {
    const q = queue()
    const seen: Seen[] = []
    const r = await remoteRun({ ...input([A], q), tree: 'tree-1' }, rdeps(fake({ a: 'ok' }, [q], seen, intact())))
    expect(r.kind).toBe('merged')
    expect(seen).toEqual([{ target: 'a', list: { runs: [{ runId: 'r1', target: 'a', since: 1000, files: 0, tree: 'tree-1' }], unreadable: 0 } }])
  })

  for (const [what, tree] of [['a/b', 'a/b'], ['a number', 7], ['256 characters', 'x'.repeat(256)]] as const) {
    it(`I2: a tree that is ${what}: the tree is dropped, the attempt kept`, () => {
      const q = queue()
      mkdirSync(join(q, 'remote'))
      const f = join(q, 'remote', 'r3.a.json')
      writeFileSync(f, `${JSON.stringify({ runId: 'r3', target: 'a', since: 5, files: 2, tree })}\n`)
      const h = tryKernelLock(f, { create: false })
      expect(h.kind).toBe('held')
      held.push(h as Extract<LockAnswer, { kind: 'held' }>)
      expect(listInFlight(q)).toEqual({ runs: [{ runId: 'r3', target: 'a', since: 5, files: 2 }], unreadable: 0 })
      held.splice(0).forEach((x) => x.release())
      unlinkSync(f)
    })
  }

  it('CONTROL I2: a tree of 255 characters with no / is kept', () => {
    const q = queue()
    mkdirSync(join(q, 'remote'))
    const f = join(q, 'remote', 'r4.a.json')
    writeFileSync(f, `${JSON.stringify({ runId: 'r4', target: 'a', since: 5, files: 2, tree: 'y'.repeat(255) })}\n`)
    const h = tryKernelLock(f, { create: false })
    held.push(h as Extract<LockAnswer, { kind: 'held' }>)
    expect(listInFlight(q).runs[0]!.tree).toBe('y'.repeat(255))
    held.splice(0).forEach((x) => x.release())
    unlinkSync(f)
  })
})
