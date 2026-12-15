// Pins `dvitest status --json` and `dvitest targets --json` (schema 1), read from a queue folder
// given with `--queue-dir`:
// - status: every slot of the budget, its overflow and the fast lane, each `free`, `held` or
//   `not-measured`. CONTROL: a free slot has no holder. A held slot names its holder (pid, alive,
//   since, label); one whose stamp cannot be read (pid 0) is `held`, never `free`. A FIFO at a slot
//   path is `not-measured`, never `free`. The waiting runs are listed;
// - targets: the machine file's targets, each with what this machine has in flight there;
// - the queue off (a relative folder): `enabled: false`, the reason, and null where nothing could
//   be measured (slots, waiting, inFlight), never an empty list;
// - a flag it does not know, or `--queue-dir` with no folder: the usage, exit 2.
// Needs a build (`npm run build`): the command runs dist/.
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { enterInFlight, tryKernelLock, type InFlightTicket, type LockAnswer } from '../src/queue/index.js'
import { cleanupFixtures, REPO, tempDir } from './support/fixture.js'
import { holder, killChildren, slotFile, waiter, waitFor } from './support/queue.js'
import { tidyQueueDir } from './support/tidy.js'

const BIN = join(REPO, 'dist', 'bin', 'dvitest.js')
const made: string[] = []
const held: Extract<LockAnswer, { kind: 'held' }>[] = []
const tickets: InFlightTicket[] = []
afterEach(() => {
  for (const h of held.splice(0)) h.release()
  for (const t of tickets.splice(0)) t.leave()
  killChildren()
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
// a HOME of its own: a plain read never reaches the user's own queue folder
const HOME = tempDir()
const cli = (args: string[], env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME, DVITEST_QUEUE_SLOTS: '1', ...env } })
const json = (args: string[], env: Record<string, string> = {}) => {
  const r = cli(args, env)
  expect(r.stderr).toBe('')
  return { code: r.status, body: JSON.parse(r.stdout) }
}

describe('dvitest status --json', () => {
  it('CONTROL: an empty queue: every slot free, with no holder, and nobody waiting', () => {
    const q = queue()
    const { code, body } = json(['status', '--json', '--queue-dir', q])
    expect(code).toBe(0)
    expect(body).toEqual({
      schema: 1,
      enabled: true,
      dir: q,
      slots: [
        { name: 'slot-0', kind: 'normal', state: 'free', what: 'free' },
        { name: 'slot-1', kind: 'overflow', state: 'free', what: 'free' },
        { name: 'fast-0', kind: 'fast', state: 'free', what: 'free' },
      ],
      waiting: { runs: [], unreadable: 0 },
    })
  })

  it('a held slot names its holder; a waiting run is listed', async () => {
    const q = queue()
    const h = await holder('dvitest', q, { budget: 1, label: 'a big run' })
    const w = waiter(q, 1, false, 3_600_000, 'a waiting run')
    await waitFor(() => w.out().includes('waiting for a slot'), 10_000, 'the waiter to wait')
    const { body } = json(['status', '--json', '--queue-dir', q])
    expect(body.slots[0]).toEqual({
      name: 'slot-0',
      kind: 'normal',
      state: 'held',
      what: 'a big run',
      holder: { pid: h.pid, alive: true, since: expect.any(Number), label: 'a big run' },
    })
    expect(body.waiting).toEqual({ runs: [expect.objectContaining({ pid: w.pid, what: 'a waiting run' })], unreadable: 0 })
  })

  it('a held slot whose stamp cannot be read (pid 0) is held, never free', () => {
    const q = queue()
    mkdirSync(join(q, 'slots'))
    const a = tryKernelLock(slotFile(q, 'slot-0'), { create: true })
    expect(a.kind).toBe('held')
    held.push(a as Extract<LockAnswer, { kind: 'held' }>)
    const { body } = json(['status', '--json', '--queue-dir', q])
    expect(body.slots[0]).toMatchObject({ name: 'slot-0', state: 'held', holder: { pid: 0, alive: false } })
  })

  it('a FIFO at a slot path is not-measured, never free, and has no holder', () => {
    const q = queue()
    mkdirSync(join(q, 'slots'))
    const f = slotFile(q, 'slot-0')
    expect(spawnSync('mkfifo', [f]).status).toBe(0)
    expect(statSync(f).isFIFO()).toBe(true)
    const r = cli(['status', '--json', '--queue-dir', q])
    expect(r.status).toBe(0)
    const s = JSON.parse(r.stdout).slots[0]
    expect(s).toEqual({ name: 'slot-0', kind: 'normal', state: 'not-measured', what: expect.stringContaining('a FIFO') })
    unlinkSync(f)
  })

  it('the queue off: enabled false, the reason, and null where nothing was measured', () => {
    const { code, body } = json(['status', '--json', '--queue-dir', 'relative/q'])
    expect(code).toBe(0)
    expect(body).toEqual({ schema: 1, enabled: false, offReason: expect.stringContaining('not an absolute path'), dir: 'relative/q', slots: null, waiting: null })
  })

  it('plain status reads the --queue-dir folder, not DVITEST_QUEUE_DIR', () => {
    const q = queue()
    const r = cli(['status', '--queue-dir', q], { DVITEST_QUEUE_DIR: queue() })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout.split('\n')[0]).toBe(`queue: ${q}`)
  })

  it('a flag it does not know, --queue-dir with no folder, or a folder that is a flag: the usage, exit 2', () => {
    const cases = [
      ['status', '--jsn'],
      ['status', '--json', '--queue-dir'],
      ['targets', '--queue-dir', '/x'],
      ['status', '--queue-dir', '--json'],
      ['targets', '--queue-dir', '--json'],
      ['status', '--json', '--queue-dir=--json'],
    ]
    for (const args of cases) {
      const r = cli(args)
      expect(r.status, args.join(' ')).toBe(2)
      expect(r.stderr).toContain('usage: dvitest run')
    }
  })

  it('the usage names each flag where it applies', () => {
    const r = cli(['status', '--jsn'])
    expect(r.stderr).toContain('dvitest status [--json] [--queue-dir DIR]')
    expect(r.stderr).toContain('dvitest targets [--json [--queue-dir DIR]]')
  })
})

describe('dvitest targets --json', () => {
  function machineFile(): string {
    const f = join(tempDir(), 'targets.json')
    writeFileSync(
      f,
      JSON.stringify({
        targets: [
          { name: 'box', transport: 'ssh', host: 'example-host', traits: ['linux'], maxFiles: 10, env: { SOME_VALUE: 'not printed' } },
          { name: 'other', transport: 'rtest', host: 'example-host-2', paused: true },
        ],
      }),
    )
    chmodSync(f, 0o600)
    return f
  }

  it('each target with what this machine has in flight there', () => {
    const q = queue()
    const f = machineFile()
    const t = enterInFlight(q, { runId: 'r7', target: 'box', since: 1234, files: 3 })
    expect(t).not.toBeNull()
    tickets.push(t!)
    const r = cli(['targets', '--json', '--queue-dir', q], { DVITEST_TARGETS_FILE: f })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).not.toContain('not printed')
    expect(JSON.parse(r.stdout)).toEqual({
      schema: 1,
      file: f,
      problem: null,
      queue: { enabled: true, dir: q },
      unreadable: 0,
      targets: [
        { name: 'box', transport: 'ssh', host: 'example-host', traits: ['linux'], maxFiles: 10, paused: false, inFlight: [{ runId: 'r7', target: 'box', since: 1234, files: 3 }] },
        { name: 'other', transport: 'rtest', host: 'example-host-2', traits: [], maxFiles: null, paused: true, inFlight: [] },
      ],
    })
  })

  it('the queue off: inFlight is null, with the reason', () => {
    const f = machineFile()
    const { code, body } = json(['targets', '--json', '--queue-dir', 'relative/q'], { DVITEST_TARGETS_FILE: f })
    expect(code).toBe(0)
    expect(body.queue).toEqual({ enabled: false, offReason: expect.stringContaining('not an absolute path'), dir: 'relative/q' })
    expect(body.unreadable).toBeNull()
    expect(body.targets.map((t: { inFlight: unknown }) => t.inFlight)).toEqual([null, null])
  })

  it('a broken machine file: the problem, no targets, exit 1', () => {
    const f = join(tempDir(), 'targets.json')
    writeFileSync(f, '{ nope')
    chmodSync(f, 0o600)
    const r = cli(['targets', '--json', '--queue-dir', queue()], { DVITEST_TARGETS_FILE: f })
    expect(r.status).toBe(1)
    expect(JSON.parse(r.stdout)).toMatchObject({ schema: 1, file: f, problem: 'it is not JSON', targets: [] })
  })
})
