// Pins THE LAST HEALTH CHECK OF EACH TARGET, kept next to the park file so a reader outside a run can
// tell a target that does not answer from one that is on:
// - H1 the route's own check of a target fails (the probe throws, naming a made-up host and an
//   address): the attempt records `ok: false` with a fixed reason that names neither, and parks as
//   before; H2 a check that answers, and a run that merges: `ok: true`;
// - H3 a target that answers but cannot start the run (not ready, exit 125): `ok: false`, "not
//   ready"; H4 a connection lost after the start (255): `ok: false`;
// - H5 the file: a failed check reads as not answering, with `since` the first failure of the series
//   (a second failure keeps it); a later good check clears it; CONTROL another target has no entry:
//   "unknown";
// - H6 a missing, unreadable (mode 000), non-JSON or malformed file or entry gives "unknown", never
//   ok;
// - H7 a status read (targetStates) starts nothing: a transport whose probe and run count calls is
//   never called.
// HEALTH IS WHETHER THE TARGET COULD TAKE A RUN, not how the run went (review round 2):
// - H8 a slot broker that says busy at the claim (exit 125, "the slot broker says busy"): the run
//   moves to the next target and nothing is recorded for the busy one; CONTROL a broker that did not
//   answer at the claim is a failure;
// - H9 with the real writer: two attempts whose probe answers and whose launch fails (not ready):
//   still failing, `at` moves to the second, `since` stays the first (a probe alone is not ok);
// - H10 seeded healthy, each of these records a failure: the transport throws before `started`, it
//   times out (124) after `started` (the broker's state reads: slot-admit.test.ts RH1-RH4); CONTROL: a run that started and then failed on its own (a garbled report, a transport
//   throw after `started`) keeps ok;
// - H11 an `at` or `since` outside the Date range (1e20) reads "unknown"; the valid entries show.
// ONE CLASSIFIER (health.ts `healthOf`): every outcome the attempt reports goes through it.
// - H12 a slot mark before `started` (killed for memory, the lease bound) is a failure; a memory
//   mark after `started` does not hide a lost connection (255) or a timeout (124); CONTROL a memory
//   mark after `started` over a working connection is the run's own: only the ok of `started`;
// - H13 an exit code before `started` (a config that throws there) is the project's own: nothing;
// - H14 a scope that could not be shown empty (the target is parked) is a failure.
// - H15 a target that printed `started`, sent a whole tar and exited 255, where the local extraction
//   throws (`into` is a file): the connection loss is still recorded;
// - H16 a broker answer that cannot be read (a state read, or the claim as the script reports it)
//   has its own reason, which reads "not usable", not "not answering"; CONTROL: no answer is still
//   brokerSilent, "not answering".
// (A broker's state read, at the route, in the wait and before the attempt, is pinned at the route:
// slot-admit.test.ts, RH1-RH4.)
import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { healthOf, notAnswering, noteHealth, parkKey, REASON, targetStates, type CheckOutcome } from '../src/remote/health.js'
import { BROKER_SILENT, remoteRun, type RemoteDeps, type RemoteInput, type SlotRead } from '../src/remote/run.js'
import type { Target, Transport, TransportRun } from '../src/remote/types.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'
import { SLOT_OOM, SLOT_OVER_TIME, SLOT_UNSTOPPED } from '../src/remote/slot.js'
import { BLOB, NO_MODULES, tarOf } from './support/tar.js'

/** What the attempt's outcomes decide, as [name, ok, reason] (nothing for a `null` decision). */
const recorder = (into: [string, boolean, string | undefined][]) => (name: string, o: CheckOutcome) => {
  const h = healthOf(o)
  if (h !== null) into.push([name, h.ok, h.ok ? undefined : h.reason])
}
/** The real writer, at `at()`, through the classifier. */
const writer = (dir: string, key: string, at: () => number) => (_name: string, o: CheckOutcome) => {
  const h = healthOf(o)
  if (h !== null) noteHealth(dir, key, h.ok, at(), h.ok ? undefined : h.reason)
}

afterAll(cleanupFixtures)

const VERSION = '5.1.2'
const HOST = 'box-zz.example.invalid'
const ADDR = '10.9.8.7'
const A: Target = { name: 'a', transport: 'rtest', host: HOST }

function transport(how: 'silent' | 'ok' | 'not-ready' | 'lost'): Transport {
  return {
    name: 'fake',
    async probe() {
      if (how === 'silent') throw new Error(`ssh: connect to host ${HOST} (${ADDR}) port 22: Operation timed out`)
    },
    async run(r: TransportRun) {
      if (how === 'not-ready') {
        r.onStderr(Buffer.from(`dvitest: target not ready: /home/someone/runs on ${HOST}\n`))
        return { code: 125, stdout: Buffer.alloc(0) }
      }
      r.onStderr(Buffer.from(`dvitest: started ${r.run}\n`))
      if (how === 'lost') return { code: 255, stdout: Buffer.alloc(0) }
      const blob = JSON.stringify([['1', '2', '3', null, 1, '4'], VERSION, [], [], {}])
      return { code: 0, stdout: tarOf({ [BLOB]: blob, rc: '0\n', top: '/target/top', modules: NO_MODULES }) }
    },
  }
}

const input = (): RemoteInput => ({
  opts: { targets: [A], health: { answerMs: 60_000, parkMs: 60_000 } },
  targets: [A],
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
})

async function attempt(how: 'silent' | 'ok' | 'not-ready' | 'lost') {
  const health: [string, boolean, string | undefined][] = []
  const parks: string[] = []
  const d: RemoteDeps = {
    out: () => {},
    stderr: () => {},
    transportFor: () => transport(how),
    isParked: () => false,
    park: (name) => parks.push(name),
    health: recorder(health),
    now: () => 10_000,
    signal: new AbortController().signal,
    ask: async () => ({ fields: {} }),
  }
  const r = await remoteRun(input(), d)
  return { r, health, parks }
}

describe('H1-H4: the attempt records the check it made', () => {
  it('H1: a check that fails: ok false, a fixed reason with no host or address; parked as before', async () => {
    const { r, health, parks } = await attempt('silent')
    expect(r.kind).toBe('local')
    expect(parks).toEqual(['a'])
    expect(health).toEqual([['a', false, expect.any(String)]])
    const reason = health[0]![2]!
    expect(reason).not.toContain(HOST)
    expect(reason).not.toContain(ADDR)
    expect(reason).not.toMatch(/example|\d+\.\d+\.\d+\.\d+|@|\//)
  })

  it('H2: a check that answers, and a run that merges: ok true', async () => {
    const { r, health } = await attempt('ok')
    expect(r.kind).toBe('merged')
    expect(health).toEqual([['a', true, undefined]])
  })

  it('H3: it answers but is not ready: ok false, "not ready", no path or host', async () => {
    const { health } = await attempt('not-ready')
    expect(health.at(-1)).toEqual(['a', false, 'not ready'])
  })

  it('H4: the connection is lost after the start: ok false', async () => {
    const { r, health } = await attempt('lost')
    expect(r.kind).toBe('red')
    expect(health.at(-1)?.[1]).toBe(false)
    expect(health.at(-1)?.[2]).not.toContain(HOST)
  })
})

describe('H5-H7: the health file, as a status reader sees it', () => {
  const B: Target = { name: 'b', transport: 'ssh', host: 'box-b' }
  const health = (dir: string, t: Target[] = [A, B], now = 50_000) => targetStates(t, { DVITEST_CACHE_DIR: dir }, now).map((s) => [s.name, s.health])

  it('H5: a failed check reads as not answering since its first failure; a good check clears it', () => {
    const dir = tempDir()
    noteHealth(dir, parkKey(A), false, 1_000, 'no answer')
    noteHealth(dir, parkKey(A), false, 2_000, 'no answer')
    expect(health(dir)).toEqual([
      ['a', { ok: false, at: new Date(2_000).toISOString(), since: new Date(1_000).toISOString(), reason: 'no answer' }],
      ['b', 'unknown'],
    ])
    noteHealth(dir, parkKey(A), true, 3_000)
    expect(health(dir)[0]).toEqual(['a', { ok: true, at: new Date(3_000).toISOString() }])
  })

  it('H6: a missing, non-JSON, malformed or unreadable file gives unknown, never ok', () => {
    expect(health(tempDir())).toEqual([['a', 'unknown'], ['b', 'unknown']])
    for (const content of ['{ nope', '[1]', JSON.stringify({ [parkKey(A)]: { ok: 'yes', at: 1 } }), JSON.stringify({ [parkKey(A)]: { ok: true } })]) {
      const dir = tempDir()
      writeFileSync(join(dir, 'health.json'), content)
      expect(health(dir)[0], content).toEqual(['a', 'unknown'])
    }
    if (process.getuid?.() !== 0) {
      const dir = tempDir()
      noteHealth(dir, parkKey(A), true, 1_000)
      chmodSync(join(dir, 'health.json'), 0o000)
      expect(health(dir)[0]).toEqual(['a', 'unknown'])
    }
  })

  it('H7: a status read starts nothing on the target', () => {
    let calls = 0
    const spy: Transport = {
      name: 'spy',
      probe: async () => {
        calls++
      },
      run: async () => {
        calls++
        return { code: 0, stdout: Buffer.alloc(0) }
      },
    }
    const dir = tempDir()
    noteHealth(dir, parkKey({ name: 'c', transport: spy }), false, 1_000, 'no answer')
    expect(targetStates([{ name: 'c', transport: spy }], { DVITEST_CACHE_DIR: dir }, 5_000)[0]!.health).toMatchObject({ ok: false })
    expect(calls).toBe(0)
  })
})

type How = 'ok' | 'not-ready' | 'busy' | 'broker-silent' | 'throw-before' | 'timeout-after' | 'throw-after' | 'garbled-after'
/** A transport whose probe answers, and whose run plays `how`. */
function playing(how: How): Transport {
  const notReady = (line: string) => async (r: TransportRun) => {
    r.onStderr(Buffer.from(`dvitest: target not ready: ${line}\n`))
    return { code: 125, stdout: Buffer.alloc(0) }
  }
  const runs: Record<How, (r: TransportRun) => Promise<{ code: number; stdout: Buffer }>> = {
    'ok': transport('ok').run,
    'not-ready': notReady(`the history is not on the target`),
    'busy': notReady('the slot broker says busy full'),
    'broker-silent': notReady(`the slot broker did not answer (connect ENOENT /run/${HOST}.sock)`),
    'throw-before': async () => {
      throw new Error(`rtest: cannot reach ${HOST} (${ADDR})`)
    },
    'timeout-after': async (r) => {
      r.onStderr(Buffer.from(`dvitest: started ${r.run}\n`))
      return { code: 124, stdout: Buffer.alloc(0) }
    },
    'throw-after': async (r) => {
      r.onStderr(Buffer.from(`dvitest: started ${r.run}\n`))
      throw new Error('the client broke')
    },
    'garbled-after': async (r) => {
      r.onStderr(Buffer.from(`dvitest: started ${r.run}\n`))
      return { code: 1, stdout: Buffer.from('not a tar') }
    },
  }
  return { name: 'fake', probe: async () => {}, run: runs[how] }
}

const SLOT: Target = { name: 'a', transport: 'rtest', host: HOST, slot: { socket: '/run/broker.sock', cpus: 2, memoryMiB: 1024 } }
const B2: Target = { name: 'b', transport: 'rtest', host: 'box-b' }

async function attempts(targets: Target[], how: Record<string, How>, o: { admit?: SlotRead | null; record?: RemoteDeps['health']; transport?: Transport; into?: string } = {}) {
  const health: [string, boolean, string | undefined][] = []
  const d: RemoteDeps = {
    out: () => {},
    stderr: () => {},
    transportFor: (t) => o.transport ?? playing(how[t.name]!),
    isParked: () => false,
    park: () => {},
    health: o.record ?? recorder(health),
    admit: async () => o.admit ?? null,
    now: () => 10_000,
    signal: new AbortController().signal,
    ask: async () => ({ fields: {} }),
  }
  const r = await remoteRun({ ...input(), targets, opts: { targets, health: { answerMs: 60_000, parkMs: 60_000 } }, ...(o.into === undefined ? {} : { into: o.into }) }, d).catch((e: unknown) => ({ kind: 'threw', e }) as const)
  return { r, health }
}

describe('H8-H10: health is whether the target could take a run', () => {
  it('H8: a broker that says busy at the claim: the run moves on, nothing is recorded for the busy target', async () => {
    const { r, health } = await attempts([SLOT, B2], { a: 'busy', b: 'ok' })
    expect(r).toMatchObject({ kind: 'merged', target: 'b' })
    expect(health.filter(([n]) => n === 'a')).toEqual([])
    expect(health).toEqual([['b', true, undefined]])
  })

  it('CONTROL H8: a broker that did not answer at the claim: a failure, with a fixed reason', async () => {
    const { health } = await attempts([SLOT], { a: 'broker-silent' })
    expect(health).toEqual([['a', false, BROKER_SILENT]])
  })

  it('H9: two attempts whose probe answers and whose launch fails: failing since the first, at the second', async () => {
    const dir = tempDir()
    let clock = 1_000
    const record = writer(dir, parkKey(A), () => clock)
    await attempts([A], { a: 'not-ready' }, { record })
    clock = 2_000
    await attempts([A], { a: 'not-ready' }, { record })
    expect(targetStates([A], { DVITEST_CACHE_DIR: dir }, 5_000)[0]!.health).toEqual({ ok: false, at: new Date(2_000).toISOString(), since: new Date(1_000).toISOString(), reason: 'not ready' })
  })

  it('H10: seeded healthy, a throw before started, a timeout after it: each a failure', async () => {
    for (const [how, reason] of [
      ['throw-before', 'the transport failed'],
      ['timeout-after', 'the transport timed out'],
    ] as const) {
      const dir = tempDir()
      noteHealth(dir, parkKey(A), true, 500)
      await attempts([A], { a: how }, { record: writer(dir, parkKey(A), () => 1_000) })
      expect(targetStates([A], { DVITEST_CACHE_DIR: dir }, 5_000)[0]!.health, how).toEqual({ ok: false, at: new Date(1_000).toISOString(), since: new Date(1_000).toISOString(), reason })
    }
  })

  it('CONTROL H10: a run that started and then failed on its own keeps ok', async () => {
    for (const how of ['garbled-after', 'throw-after'] as const) {
      const { r, health } = await attempts([A], { a: how })
      expect(r.kind, how).toBe('red')
      expect(health, how).toEqual([['a', true, undefined]])
    }
  })
})

describe('H11: an entry the reader cannot show', () => {
  it('an at or since of 1e20 reads unknown; the valid entries still show', () => {
    const dir = tempDir()
    const B: Target = { name: 'b', transport: 'ssh', host: 'box-b' }
    const C: Target = { name: 'c', transport: 'ssh', host: 'box-c' }
    writeFileSync(
      join(dir, 'health.json'),
      JSON.stringify({ [parkKey(A)]: { ok: true, at: 1e20 }, [parkKey(B)]: { ok: false, at: 1_000, since: -1e20, reason: 'not ready' }, [parkKey(C)]: { ok: true, at: 1_000 } }),
    )
    expect(targetStates([A, B, C], { DVITEST_CACHE_DIR: dir }, 5_000).map((x) => [x.name, x.health])).toEqual([
      ['a', 'unknown'],
      ['b', 'unknown'],
      ['c', { ok: true, at: new Date(1_000).toISOString() }],
    ])
  })
})

/** A slot target's transport whose run returns the script's tar with `marks`, after `started` or not,
 *  with the transport's exit `code`. */
function marking(marks: string[], started: boolean, code: number): Transport {
  return {
    name: 'fake',
    probe: async () => {},
    run: async (r: TransportRun) => {
      if (started) r.onStderr(Buffer.from(`dvitest: started ${r.run}\n`))
      return { code, stdout: tarOf({ rc: '137\n', top: '/target/top', ...Object.fromEntries(marks.map((m) => [m, '1024\n'])) }) }
    },
  }
}

describe('H12-H14: the attempt\'s other ends, through the one classifier', () => {
  const ends = async (t: Transport) => (await attempts([SLOT], { a: 'ok' }, { transport: t })).health

  it('H12: killed for memory, or past the lease bound, before started: a failure', async () => {
    expect(await ends(marking([SLOT_OOM], false, 137))).toEqual([['a', false, REASON.oomBeforeStart]])
    const over = await ends(marking([SLOT_OVER_TIME], false, 137))
    expect(over.length).toBeGreaterThan(0)
    expect(over.every(([n, ok, why]) => n === 'a' && !ok && why === REASON.overTimeBeforeStart)).toBe(true)
  })

  it('H12: a memory mark after started does not hide a lost connection or a timeout', async () => {
    expect(await ends(marking([SLOT_OOM], true, 255))).toEqual([['a', true, undefined], ['a', false, REASON.connectionLost]])
    expect(await ends(marking([SLOT_OOM], true, 124))).toEqual([['a', true, undefined], ['a', false, REASON.timedOut]])
  })

  it('CONTROL H12: a memory mark after started over a working connection is the run\'s own: only the ok of started', async () => {
    expect(await ends(marking([SLOT_OOM], true, 137))).toEqual([['a', true, undefined]])
  })

  it('H13: an exit code before started (the project\'s config threw there): nothing is recorded', async () => {
    const t: Transport = { name: 'fake', probe: async () => {}, run: async () => ({ code: 1, stdout: Buffer.alloc(0) }) }
    const { r, health } = await attempts([A], { a: 'ok' }, { transport: t })
    expect(r.kind).toBe('local')
    expect(health).toEqual([])
  })

  it('H14: a scope that could not be shown empty: a failure (the target is parked)', async () => {
    expect((await ends(marking([SLOT_UNSTOPPED], true, 0))).at(-1)).toEqual(['a', false, REASON.scopeUnstopped])
  })
})

describe('H15-H16', () => {
  it('H15: started, a whole tar, exit 255, and the local extraction throws: the connection loss is recorded', async () => {
    const t = transport('ok')
    const lost: Transport = { ...t, run: async (r) => ({ ...(await t.run(r)), code: 255 }) }
    const into = join(tempDir(), 'a-file')
    writeFileSync(into, 'not a folder')
    const { health } = await attempts([A], { a: 'ok' }, { transport: lost, into })
    expect(health).toEqual([['a', true, undefined], ['a', false, REASON.connectionLost]])
  })

  it('H16: an answer that cannot be read: its own reason, not usable; CONTROL: no answer is brokerSilent, not answering', () => {
    const bad = healthOf({ kind: 'broker-read', answer: 'unreadable' })
    expect(bad).toEqual({ ok: false, reason: REASON.brokerUnreadable })
    expect(REASON.brokerUnreadable).toBe("the slot broker's answer cannot be read")
    expect(notAnswering(REASON.brokerUnreadable)).toBe(false)
    expect(healthOf({ kind: 'broker-read', answer: 'silent' })).toEqual({ ok: false, reason: REASON.brokerSilent })
    expect(notAnswering(REASON.brokerSilent)).toBe(true)
  })

  it('H16: a claim answer that cannot be read (the script says so): its own reason', async () => {
    const t: Transport = {
      name: 'fake',
      probe: async () => {},
      run: async (r: TransportRun) => (r.onStderr(Buffer.from("dvitest: target not ready: the slot broker's answer cannot be read (refused v2)\n")), { code: 125, stdout: Buffer.alloc(0) }),
    }
    expect((await attempts([SLOT], { a: 'ok' }, { transport: t })).health).toEqual([['a', false, REASON.brokerUnreadable]])
  })
})
