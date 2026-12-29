// Pins THE SLOT'S ADMISSION on this machine (a target key `slot: { socket, cpus, memoryMiB }`: the
// target is a CI runner host that shares one slot pool with CI through a slot broker):
// - the config: `slot` is checked like maxFiles (an absolute socket path, integer cpus and memoryMiB
//   of 1 or more, no other key), in the project config and in the machine file; leaseMaxMin and
//   neverLocalMaxMin are numbers above 0, leaseMaxMin at most 1440. CONTROL: a good slot and good
//   bounds pass.
// - the broker's `state` answer (`in_use=N waiters=N dvitest_in_use=N limit=N`, or the four numbers
//   in that order): waiters > 0, no free slot, `off`, an unparsable answer or no answer = busy for
//   this run, with a why; so is a field twice, a field it does not have (`constructor` and `__proto__` too), or a line
//   over 256 bytes;
//   CONTROL waiters 0 and a free slot = may claim.
// - THE STATE CLIENT (node code run on the target) against a stub broker on a local Unix socket: it
//   sends `state` and prints the answer line; no socket or no answer in its bound -> exit 1.
// - the route (chooseRoute's `admit`): a busy slot target is left out like a parked one (the pool,
//   preferFiles, the manual route); CONTROL a free one takes the run; a target with no `slot` is
//   never asked. The route asks only when the run would leave (a free local slot asks nothing).
// - the whole-suite estimate: neverLocal may return `{ reason, cpuSeconds }`; per target with
//   `slot` the estimate is cpuSeconds / cpus + its setup (p50 of the journal's targetWaitS, else
//   120 s); over neverLocalMaxMin (default 60) the target does not take the run; none left -> the
//   never-runs-here line with "run the whole suite in CI". CONTROL under -> sent. No cpuSeconds (or
//   the plain string form) -> sent, and one line says no bound applies.
// - routeStart end to end, with a transport whose slotState runs the real state client against the
//   stub: waiters 1 -> not sent (CONTROL waiters 0 -> sent); waiters by the time of the attempt
//   (the state is read again there) -> not sent; no answer -> not sent; a neverLocal run
//   with a busy slot waits, asking the state again each re-check, and is sent once it frees
//   (CONTROL: still busy at the bound -> the start fails with the never-runs-here line). Several
//   silent brokers are asked together, cut at the wait's bound; a close ends a hanging ask, and a Ctrl-C the attempt's
//   own ask (nothing sent). The script
//   sent runs in the slot's scope, with leaseMaxMin's bound (CONTROL: unset -> 90 min), and puts the
//   target's `wrap` in front of the tests. `wrap` is a non-empty list of non-empty words (project
//   config and machine file). FAILS CLOSED: a slot target with no wrap line (or an empty one) is
//   refused at config load (the machine file too); CONTROL: no slot and no wrap passes as today.
// - THE STATE CLIENT forwards no answer line over 256 bytes (exit 1, nothing printed; CONTROL: 256
//   bytes are printed).
// - A TARGET THE POLICY REFUSES gets no state read (the manual route, the auto route): refused, the
//   broker asked nothing, nothing sent. CONTROL: no refusal -> asked and sent.
// - ROUND 4: a refused target is LEFT OUT of the route, neither free nor busy: [A refused, B busy]
//   -> the run waits and asks B again, sent to B once it frees, each policy asked once; CONTROL:
//   every target refused -> the run is refused, no state read. A policy still pending in the wait
//   holds it neither past its bound nor past a Ctrl-C, and no state read follows. Three silent
//   brokers are asked AT ONCE (each first request within 1 s of the first). THE STATE PROBE runs
//   node as the run script does: a PATH folder in the folder of the runs or the git cache (a node
//   there linking to a trusted one too), or a trusted folder whose node links into the folder of the
//   runs -> nothing runs, the broker is asked nothing; CONTROL: a trusted shim runs by its found
//   path, in `/`, and the answer comes back.
// - ROUND 5: a PATH folder spelled outside whose real path is in the folder of the runs -> the probe
//   runs nothing (CONTROL: a link to a trusted folder answers). [A preferred and refused; B busy] ->
//   the run waits for B, asks it again and is sent there, A asked nothing. A parked target that comes
//   back in the wait and is refused leaves it: with none left the run is refused at once, no state
//   read (CONTROL: not refused -> sent there). DVITEST_TARGET refused and a --changed run: it runs
//   here, nothing asked of the target, no refused row.
// - ROUND 6: [A preferred and refused; B, C] all refused -> no state read, the run refused; B permitted
//   and busy -> its policy before its state, and the wait keeps it (CONTROL: free -> sent there). A
//   policy that hangs in the wait -> the local slot that frees is taken within a re-check. The probe
//   answers under a login shell that is not POSIX, and runs nothing of a session's BASH_ENV or PATH.
// - ROUND 7: a policy that has not answered at a wait round's first read and refuses by its next (the same
//   round, or the next round) -> no state read, no probe, no run. A broker that never answers in the wait:
//   each read cut at one interval, at least one interval between two reads; a local slot that frees is taken
//   within one interval meanwhile.
// - THE TARGETS IN ORDER, to the first that takes the run (the route and the wait): two targets with no slot,
//   the first admits -> only its policy is asked (CONTROL: it refuses -> the next is asked and takes it);
//   [A no slot refused, B slot busy then free] -> nothing sent to A, the run waits and goes to B; [A no slot back
//   from a park and refused, B busy] in the wait -> A left out, the wait goes on to B; [A refused, B refused] ->
//   refused, no state read; CONTROL [A no slot admits, B slot busy] -> sent to A, B asked nothing.
// - ROUND 8: a local slot that frees while the broker's (free) answer is on its way wins: the local slot, nothing sent.
//   ROUND 9: the same with a clock that stands still across the read (it moves only in the wait's sleeps).
// - RH1-RH4 (step 4, health): every state read records through the one classifier, seeded with ok:
//   RH1 a broker that does not answer at the route's read is a failure ("the slot broker did not
//   answer"), and a second such start moves `at` and keeps `since`; RH2 an answer that cannot be read
//   is a failure with its own reason; RH3 busy leaves health as it was; RH4 reads in the wait that the wait itself
//   cut (its re-check interval) leave it as it was; RH5 free at the route, then an answer that cannot
//   be read at the read before the attempt replaces a seeded ok; RH6 a wait read that is not cut
//   and gets an answer that cannot be read replaces a seeded ok.
// - BUSY AT THE SEND (the route read the slot free, the attempt reads it taken): with time left in the
//   bound the run waits again, reads the state again and is sent once it frees, with the line "has a
//   free slot" (not "no longer parked"; for a limited target too, not "has room under its limit") and
//   never "running here". CONTROLS: a broker that does not answer at the send is not full (no wait,
//   nothing sent); busy with the bound spent: no wait, "stays here", and the skip line says "running here".
import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REMOTE_FEATURES } from '../src/index.js'
import { QueueRun } from '../src/plugin.js'
import { checkRemoteOptions } from '../src/remote/config.js'
import { readMachineFile } from '../src/remote/machine.js'
import { chooseRoute, MACHINE_LIMITS, type RouteDeps, type RunShape } from '../src/remote/route.js'
import { noteHealth, park, parkKey, targetStates } from '../src/remote/health.js'
import { parseSlotState, SLOT_STATE_CLIENT, slotBusy } from '../src/remote/slot.js'
import { routeStart, type RouteSeams } from '../src/remote/start.js'
import { sshTransport } from '../src/remote/transports.js'
import type { RemoteOptions, Target, Transport, TransportRun } from '../src/remote/types.js'
import { stubBroker, type StubBroker } from './support/broker.js'
import { fakeSsh, strictShell, withFakeEnv } from './support/fake-tools.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'
import { holder, kill, waitFor } from './support/queue.js'
import { freshRemote } from './support/remote.js'
import { tarOf } from './support/tar.js'

/** The programs a cell plants in a session's PATH folder (each leaves a mark and fails). */
const PLANTED = ['bash', 'sh', 'cat', 'mkdir', 'rm', 'chmod', 'printf', 'head', 'wc', 'date', 'kill', 'git', 'readlink', 'ls', 'env', 'rsync', 'mktemp', 'tr', 'od', 'sleep', 'umask', 'true']

afterAll(cleanupFixtures)

const SLOT = { socket: '/run/example/broker.sock', cpus: 8, memoryMiB: 12288 }
const BOX: Target = { name: 'box', transport: 'ssh', host: 'example-host', traits: ['linux', 'x64'], slot: SLOT }
const PLAIN: Target = { name: 'plain', transport: 'ssh', host: 'example-host-2', traits: ['linux', 'x64'] }

describe('the config: slot, leaseMaxMin, neverLocalMaxMin', () => {
  const t = (slot: unknown) => ({ targets: [{ ...PLAIN, slot, wrap: ['/usr/local/bin/sandbox'] } as Target] })
  const bad: [string, unknown, RegExp][] = [
    ['not an object', 'yes', /slot must be an object of socket, cpus and memoryMiB/],
    ['a relative socket', { ...SLOT, socket: 'broker.sock' }, /slot.socket must be an absolute path/],
    ['a socket with a newline', { ...SLOT, socket: '/run/a\nb' }, /slot.socket must be an absolute path/],
    ['cpus 0', { ...SLOT, cpus: 0 }, /slot.cpus must be an integer of 1 or more/],
    ['cpus 1.5', { ...SLOT, cpus: 1.5 }, /slot.cpus must be an integer of 1 or more/],
    ['memoryMiB "12G"', { ...SLOT, memoryMiB: '12G' }, /slot.memoryMiB must be an integer of 1 or more/],
    ['no memoryMiB', { socket: SLOT.socket, cpus: 8 }, /slot.memoryMiB must be an integer of 1 or more/],
    ['an unknown key', { ...SLOT, limit: 3 }, /slot: unknown key "limit"/],
  ]
  for (const [what, slot, msg] of bad) {
    it(`a slot with ${what} is refused, naming the target`, () => {
      expect(() => checkRemoteOptions(t(slot))).toThrow(new RegExp(`target "plain": ${msg.source}`))
    })
  }
  for (const [what, wrap] of [['a string', 'bwrap'], ['an empty list', []], ['an empty word', ['bwrap', '']], ['a number', [1]]] as const) {
    it(`wrap as ${what} is refused`, () => {
      expect(() => checkRemoteOptions({ targets: [{ ...PLAIN, wrap } as unknown as Target] })).toThrow(/target "plain": wrap must be a list of words, none empty/)
    })
  }
  it('FAILS CLOSED: a slot target with no wrap line, or an empty one, is refused, naming the target', () => {
    for (const wrap of [undefined, []]) {
      expect(() => checkRemoteOptions({ targets: [{ ...PLAIN, slot: SLOT, ...(wrap === undefined ? {} : { wrap }) } as Target] })).toThrow(/^dvitest: target "plain": a slot target needs a wrap line/)
    }
    const f = join(tempDir(), 'targets.json')
    writeFileSync(f, JSON.stringify({ targets: [{ name: 'box', transport: 'ssh', host: 'example-host', slot: SLOT }] }), { mode: 0o600 })
    expect(readMachineFile({ DVITEST_TARGETS_FILE: f }, null)).toMatchObject({ targets: [], problem: expect.stringMatching(/target "box": a slot target needs a wrap line/) })
  })
  it('CONTROL: a target with no slot and no wrap passes as today', () => {
    expect(() => checkRemoteOptions({ targets: [PLAIN] })).not.toThrow()
  })
  it('CONTROL: a wrap line passes, and the machine file accepts it', () => {
    expect(() => checkRemoteOptions({ targets: [{ ...PLAIN, wrap: ['/usr/local/bin/sandbox', '--ro'] }] })).not.toThrow()
    const f = join(tempDir(), 'targets.json')
    writeFileSync(f, JSON.stringify({ targets: [{ name: 'box', transport: 'ssh', host: 'example-host', wrap: ['/usr/local/bin/sandbox'] }] }), { mode: 0o600 })
    expect(readMachineFile({ DVITEST_TARGETS_FILE: f }, null).targets[0]!.wrap).toEqual(['/usr/local/bin/sandbox'])
  })
  for (const k of ['leaseMaxMin', 'neverLocalMaxMin'] as const) {
    for (const v of [0, -1, Number.NaN, '90', Number.POSITIVE_INFINITY]) {
      it(`${k} ${String(v)} is refused`, () => {
        expect(() => checkRemoteOptions({ [k]: v } as RemoteOptions)).toThrow(new RegExp(`${k} must be a number of minutes above 0`))
      })
    }
  }
  it('leaseMaxMin over 1440 (a day) is refused, so its timer cannot overflow', () => {
    expect(() => checkRemoteOptions({ leaseMaxMin: 1441 } as RemoteOptions)).toThrow(/leaseMaxMin must be a number of minutes above 0, at most 1440/)
    expect(() => checkRemoteOptions({ leaseMaxMin: 1e9 } as RemoteOptions)).toThrow(/at most 1440/)
  })
  it('CONTROL: leaseMaxMin 1440 passes', () => {
    expect(() => checkRemoteOptions({ leaseMaxMin: 1440 } as RemoteOptions)).not.toThrow()
  })
  it('CONTROL: a good slot, leaseMaxMin and neverLocalMaxMin pass', () => {
    expect(() => checkRemoteOptions({ ...t(SLOT), leaseMaxMin: 90, neverLocalMaxMin: 0.5 })).not.toThrow()
  })
  it('the machine file accepts a slot; a bad one breaks the file', () => {
    const f = join(tempDir(), 'targets.json')
    writeFileSync(f, JSON.stringify({ targets: [{ name: 'box', transport: 'ssh', host: 'example-host', slot: SLOT, wrap: ['/usr/local/bin/sandbox'] }] }), { mode: 0o600 })
    const r = readMachineFile({ DVITEST_TARGETS_FILE: f }, null)
    expect(r.problem).toBeNull()
    expect(r.targets[0]!.slot).toEqual(SLOT)
    writeFileSync(f, JSON.stringify({ targets: [{ name: 'box', transport: 'ssh', host: 'example-host', slot: { ...SLOT, cpus: 0 } }] }), { mode: 0o600 })
    expect(readMachineFile({ DVITEST_TARGETS_FILE: f }, null).problem).toMatch(/target "box": slot.cpus/)
  })
  it('REMOTE_FEATURES names slot, wrap, leaseMaxMin and neverLocalMaxMin', () => {
    expect(REMOTE_FEATURES).toEqual(expect.arrayContaining(['slot', 'wrap', 'leaseMaxMin', 'neverLocalMaxMin']))
  })
})

describe("the broker's state answer", () => {
  it('reads the key form and the bare four numbers', () => {
    expect(parseSlotState('in_use=2 waiters=0 dvitest_in_use=1 limit=3')).toEqual({ inUse: 2, waiters: 0, dvitestInUse: 1, limit: 3 })
    expect(parseSlotState('limit=3 waiters=0 in_use=2 dvitest_in_use=1')).toEqual({ inUse: 2, waiters: 0, dvitestInUse: 1, limit: 3 })
    expect(parseSlotState('2 0 1 3')).toEqual({ inUse: 2, waiters: 0, dvitestInUse: 1, limit: 3 })
    expect(parseSlotState('off')).toBe('off')
    expect(parseSlotState('in_use=2 waiters=0 limit=3')).toBeNull()
    // a name an object has of its own (its prototype) is no field of the protocol
    expect(parseSlotState('in_use=2 waiters=0 dvitest_in_use=1 limit=3 constructor=1')).toBeNull()
    expect(parseSlotState('in_use=2 waiters=0 dvitest_in_use=1 limit=3 __proto__=1')).toBeNull()
    expect(parseSlotState('in_use=2 waiters=0 dvitest_in_use=1 limit=3 toString=1')).toBeNull()
    expect(parseSlotState('2 0 1')).toBeNull()
    expect(parseSlotState('granted')).toBeNull()
  })
  it('a duplicate field, an extra field, or a line over 256 bytes cannot be read (busy)', () => {
    expect(parseSlotState('in_use=0 in_use=2 waiters=0 dvitest_in_use=1 limit=3')).toBeNull()
    expect(parseSlotState('in_use=2 waiters=0 dvitest_in_use=1 limit=3 extra=x')).toBeNull()
    expect(parseSlotState('2 0 1 3 4')).toBeNull()
    // 43 characters, then 80 ideographic spaces: 123 characters, 283 bytes
    expect(parseSlotState(`in_use=2 waiters=0 dvitest_in_use=1 limit=3${'\u3000'.repeat(80)}`)).toBeNull()
    expect(slotBusy('in_use=2 waiters=0 dvitest_in_use=1 limit=3 extra=x')).toMatch(/^the slot broker's answer cannot be read/)
  })
  it('CONTROL: the same line, plain, is read', () => {
    expect(parseSlotState('in_use=2 waiters=0 dvitest_in_use=1 limit=3')).toEqual({ inUse: 2, waiters: 0, dvitestInUse: 1, limit: 3 })
  })
  it('busy: waiters, no free slot, off, unparsable, no answer', () => {
    expect(slotBusy('in_use=1 waiters=1 dvitest_in_use=0 limit=3')).toBe('1 CI job waits for a slot')
    expect(slotBusy('in_use=3 waiters=0 dvitest_in_use=1 limit=3')).toBe('every slot is in use (3 of 3)')
    expect(slotBusy('off')).toBe('the slot broker takes no dvitest run now (off)')
    expect(slotBusy('what')).toBe('the slot broker\'s answer cannot be read ("what")')
    expect(slotBusy(null)).toBe('the slot broker did not answer')
  })
  it('CONTROL: waiters 0 and a free slot: may claim', () => {
    expect(slotBusy('in_use=2 waiters=0 dvitest_in_use=1 limit=3')).toBeNull()
  })
})

/** The state client, run as the target runs it: `node -e SLOT_STATE_CLIENT <socket> <ms>`. */
const askState = (socket: string, ms = 2000): Promise<{ code: number; out: string; err: string }> =>
  new Promise((resolve) => {
    execFile(process.execPath, ['-e', SLOT_STATE_CLIENT, socket, String(ms)], (e, out, err) => resolve({ code: e === null ? 0 : typeof e.code === 'number' ? e.code : 1, out, err }))
  })

describe('round 4, P1-2: the state probe runs node as the run script does', () => {
  const slot = (socket: string) => ({ socket, cpus: 2, memoryMiB: 1024 })
  const probe = (home: string, t: Target, socket: string, vars: Record<string, string> = {}) =>
    withFakeEnv({ FAKE_HOME: home, ...vars }, () =>
      sshTransport()
        .slotState!(t, { socket, answerMs: 5000, signal: new AbortController().signal })
        .then(
          (out) => ({ out }),
          (e: Error) => ({ err: e.message }),
        ),
    )
  it('a PATH folder in the folder of the runs: the probe runs nothing from it, and the target reads busy', async () => {
    const b = await stubBroker(join(tempDir(), 'p.sock'))
    const home = tempDir()
    const bad = join(home, 'dv-runs', 'an-old-run', 'bin')
    mkdirSync(bad, { recursive: true })
    const marker = join(tempDir(), 'ran')
    writeFileSync(join(bad, 'node'), `#!/bin/bash\n: > '${marker}'\nexec '${process.execPath}' "$@"\n`)
    chmodSync(join(bad, 'node'), 0o755)
    try {
      const got = await probe(home, { name: 'box', transport: 'ssh', host: 'h', ssh: [fakeSsh()], env: { PATH: `${bad}:${dirname(process.execPath)}:/usr/bin:/bin` }, slot: slot(b.path) }, b.path)
      expect(got).toMatchObject({ err: expect.stringContaining('the folder of the runs') })
      expect(existsSync(marker), 'the planted node never ran').toBe(false)
      expect(b.requests).toEqual([])
    } finally {
      await b.stop()
    }
  })
  // each check on its own: a PATH folder there whose node is a link to a trusted one (the link can be
  // changed between the check and the run), the git cache, and a trusted folder whose node is a link
  // into the folder of the runs
  const refusedBy = async (home: string, path: string, why: RegExp) => {
    const b = await stubBroker(join(tempDir(), 'p.sock'))
    try {
      const got = await probe(home, { name: 'box', transport: 'ssh', host: 'h', ssh: [fakeSsh()], env: { PATH: path }, slot: slot(b.path) }, b.path)
      expect(got).toMatchObject({ err: expect.stringMatching(why) })
      expect(b.requests).toEqual([])
    } finally {
      await b.stop()
    }
  }
  it('a PATH folder in the folder of the runs whose node links to a trusted node: refused for the folder', async () => {
    const home = tempDir()
    const bad = join(home, 'dv-runs', 'an-old-run', 'bin')
    mkdirSync(bad, { recursive: true })
    symlinkSync(process.execPath, join(bad, 'node'))
    await refusedBy(home, `${bad}:/usr/bin:/bin`, /the PATH has a folder in the folder of the runs or the git cache/)
  })
  it('a PATH folder in the git cache whose node links to a trusted node: refused for the folder', async () => {
    const home = tempDir()
    const bad = join(home, '.dvitest', 'git', 'p.git', 'hooks')
    mkdirSync(bad, { recursive: true })
    symlinkSync(process.execPath, join(bad, 'node'))
    await refusedBy(home, `${bad}:/usr/bin:/bin`, /the PATH has a folder in the folder of the runs or the git cache/)
  })
  it('a trusted PATH folder whose node links into the folder of the runs: refused for node, which never runs', async () => {
    const home = tempDir()
    const bad = join(home, 'dv-runs', 'an-old-run', 'bin')
    mkdirSync(bad, { recursive: true })
    const marker = join(tempDir(), 'ran')
    writeFileSync(join(bad, 'node'), `#!/bin/bash\n: > '${marker}'\nexec '${process.execPath}' "$@"\n`)
    chmodSync(join(bad, 'node'), 0o755)
    const shim = tempDir()
    symlinkSync(join(bad, 'node'), join(shim, 'node'))
    await refusedBy(home, `${shim}:/usr/bin:/bin`, /node is in the folder of the runs or the git cache/)
    expect(existsSync(marker)).toBe(false)
  })
  it('round 6, P3(a): under a login shell that is not POSIX (fish, tcsh), the probe still answers', async () => {
    const b = await stubBroker(join(tempDir(), 'p.sock'))
    try {
      const got = await probe(tempDir(), { name: 'box', transport: 'ssh', host: 'h', ssh: [fakeSsh()], slot: slot(b.path) }, b.path, { FAKE_SSH_SHELL: strictShell() })
      expect(got).toEqual({ out: 'in_use=1 waiters=0 dvitest_in_use=0 limit=3\n' })
    } finally {
      await b.stop()
    }
  })
  it('round 6, P3(a): a BASH_ENV and a PATH folder outside the system folders, set by the session: the probe runs nothing of them', async () => {
    const b = await stubBroker(join(tempDir(), 'p.sock'))
    const marks = tempDir()
    const planted = tempDir()
    for (const name of PLANTED) {
      writeFileSync(join(planted, name), `#!/bin/sh\n: > '${marks}/${name}'\nexit 1\n`)
      chmodSync(join(planted, name), 0o755)
    }
    writeFileSync(join(planted, 'benv'), `: > '${marks}/benv'\n`)
    const rc = join(tempDir(), 'rc')
    writeFileSync(rc, `export PATH='${planted}':"$PATH"\nexport BASH_ENV='${planted}/benv'\n`)
    try {
      const got = await probe(tempDir(), { name: 'box', transport: 'ssh', host: 'h', ssh: [fakeSsh()], slot: slot(b.path) }, b.path, { FAKE_SSH_RC: rc })
      expect(readdirSync(marks)).toEqual([])
      expect(got).toEqual({ out: 'in_use=1 waiters=0 dvitest_in_use=0 limit=3\n' })
    } finally {
      await b.stop()
    }
  })
  it('round 5, P1-3: a PATH folder spelled outside whose REAL path is in the folder of the runs (its node links to a trusted node): refused for the folder', async () => {
    const home = tempDir()
    const bad = join(home, 'dv-runs', 'an-old-run', 'bin')
    mkdirSync(bad, { recursive: true })
    symlinkSync(process.execPath, join(bad, 'node'))
    const link = join(tempDir(), 'bin')
    symlinkSync(bad, link)
    await refusedBy(home, `${link}:/usr/bin:/bin`, /the PATH has a folder in the folder of the runs or the git cache/)
  })
  it('round 5, P1-3 CONTROL: a PATH folder that is a link to a trusted folder: the answer comes back', async () => {
    const b = await stubBroker(join(tempDir(), 'p.sock'))
    const home = tempDir()
    const real = tempDir()
    symlinkSync(process.execPath, join(real, 'node'))
    const link = join(tempDir(), 'bin')
    symlinkSync(real, link)
    try {
      const got = await probe(home, { name: 'box', transport: 'ssh', host: 'h', ssh: [fakeSsh()], env: { PATH: `${link}:/usr/bin:/bin` }, slot: slot(b.path) }, b.path)
      expect(got).toEqual({ out: 'in_use=1 waiters=0 dvitest_in_use=0 limit=3\n' })
    } finally {
      await b.stop()
    }
  })
  it('CONTROL: a trusted shim outside those folders runs, by the path it was found at, in `/`, and the answer comes back', async () => {
    const b = await stubBroker(join(tempDir(), 'p.sock'))
    const home = tempDir()
    const shim = tempDir()
    const log = join(tempDir(), 'shim')
    writeFileSync(join(shim, 'node'), `#!/bin/bash\nprintf '%s|%s\\n' "$0" "$(pwd -P)" > '${log}'\nexec '${process.execPath}' "$@"\n`)
    chmodSync(join(shim, 'node'), 0o755)
    try {
      const got = await probe(home, { name: 'box', transport: 'ssh', host: 'h', ssh: [fakeSsh()], env: { PATH: `${shim}:/usr/bin:/bin` }, slot: slot(b.path) }, b.path)
      expect(got).toEqual({ out: 'in_use=1 waiters=0 dvitest_in_use=0 limit=3\n' })
      expect(readFileSync(log, 'utf8')).toBe(`${join(shim, 'node')}|/\n`)
    } finally {
      await b.stop()
    }
  })
})

describe('the state client (node code run on the target)', () => {
  let b: StubBroker
  beforeEach(async () => {
    b = await stubBroker(join(tempDir(), 'b.sock'), { state: 'in_use=1 waiters=1 dvitest_in_use=0 limit=3' })
  })
  afterEach(() => b.stop())
  it('sends `state` and prints the answer line', async () => {
    expect(await askState(b.path)).toEqual({ code: 0, out: 'in_use=1 waiters=1 dvitest_in_use=0 limit=3\n', err: '' })
    expect(b.requests.map((r) => r.line)).toEqual(['state'])
  })
  it('no socket: exit 1 with why', async () => {
    const r = await askState(join(tempDir(), 'none.sock'))
    expect(r.code).toBe(1)
    expect(r.err).toMatch(/ENOENT/)
  })
  it('an answer line over 256 bytes, in one piece with its newline: exit 1, nothing printed', async () => {
    b.answers.state = 'x'.repeat(300)
    const r = await askState(b.path)
    expect(r).toMatchObject({ code: 1, out: '' })
    expect(r.err).toMatch(/an answer over 256 bytes/)
  })
  it('CONTROL: a line of 256 bytes: printed', async () => {
    b.answers.state = 'x'.repeat(256)
    expect(await askState(b.path)).toMatchObject({ code: 0, out: `${'x'.repeat(256)}\n` })
  })
  it('no answer in its bound: exit 1', async () => {
    b.answers.state = '(hang)'
    const r = await askState(b.path, 300)
    expect(r).toMatchObject({ code: 1, out: '' })
    expect(r.err).toMatch(/no answer in 300 ms/)
  })
})

const shape: RunShape = { watch: false, ui: false, update: false, coverage: false, mergeReports: false, standalone: false, browser: false, blobReporter: false, command: 'run' }
const files = (n: number): string[] => Array.from({ length: n }, (_, i) => `/top/tests/f${i}.test.ts`)

/** No local slot free, so an auto run leaves; every slot target answers `busy` when named. */
const deps = (busy: string[], o: Partial<RouteDeps> = {}): RouteDeps & { asked: string[] } => {
  const asked: string[] = []
  return {
    env: {},
    localTraits: ['linux', 'x64'],
    localSlotFree: async () => false,
    isParked: () => false,
    claim: () => true,
    files: async () => files(3),
    admit: async (t) => (asked.push(t.name), busy.includes(t.name) ? '1 CI job waits for a slot' : null),
    asked,
    ...o,
  }
}

describe('the route: a busy slot target is left out for this run', () => {
  it('a busy slot target is left out of the pool; the next target takes the run', async () => {
    expect(await chooseRoute({ route: 'auto', targets: [BOX, PLAIN] }, shape, deps(['box']))).toEqual({ kind: 'remote', targets: [PLAIN] })
  })
  it('CONTROL: a free slot target takes the run', async () => {
    expect(await chooseRoute({ route: 'auto', targets: [BOX, PLAIN] }, shape, deps([]))).toEqual({ kind: 'remote', targets: [BOX, PLAIN] })
  })
  it('every target busy -> the wait choice (as for a parked one), the reason naming the slot', async () => {
    const c = await chooseRoute({ route: 'auto', targets: [BOX] }, shape, deps(['box']))
    expect(c).toMatchObject({ kind: 'local', stay: 'no healthy target', fit: [BOX], reason: 'no target has a free slot (box: 1 CI job waits for a slot)' })
  })
  it('a target with no slot is never asked', async () => {
    const d = deps([])
    await chooseRoute({ route: 'auto', targets: [PLAIN] }, shape, d)
    expect(d.asked).toEqual([])
  })
  it('a free local slot asks nothing', async () => {
    const d = deps(['box'], { localSlotFree: async () => true })
    expect(await chooseRoute({ route: 'auto', targets: [BOX] }, shape, d)).toMatchObject({ kind: 'local', stay: 'local slot free' })
    expect(d.asked).toEqual([])
  })
  it('preferFiles: a busy preferred target is not preferred', async () => {
    const big = { ...BOX, preferFiles: 2 }
    const d = deps(['box'], { localSlotFree: async () => true })
    expect(await chooseRoute({ route: 'auto', targets: [big] }, shape, d)).toMatchObject({ kind: 'local', stay: 'local slot free' })
    expect(await chooseRoute({ route: 'auto', targets: [big] }, shape, deps([], { localSlotFree: async () => true }))).toMatchObject({ kind: 'remote', targets: [big], routedBy: 'preferFiles' })
  })
  it('the manual route: a busy named target -> here, with the why', async () => {
    const c = await chooseRoute({ targets: [BOX] }, shape, deps(['box'], { env: { DVITEST_TARGET: 'box' } }))
    expect(c).toMatchObject({ kind: 'local', quiet: false, reason: 'target "box" has no free slot (1 CI job waits for a slot)' })
    expect(await chooseRoute({ targets: [BOX] }, shape, deps([], { env: { DVITEST_TARGET: 'box' } }))).toEqual({ kind: 'remote', targets: [BOX] })
  })
})

describe('the whole-suite estimate', () => {
  const never = (cpuSeconds?: number) => (cpuSeconds === undefined ? () => 'the whole suite' : () => ({ reason: 'the whole suite', cpuSeconds }))
  const run = (o: Partial<RemoteOptions>, d: Partial<RouteDeps> = {}) => {
    const said: string[] = []
    return chooseRoute({ route: 'auto', targets: [BOX], ...o }, shape, { ...deps([]), say: (l) => said.push(l), ...d }).then((c) => ({ c, said }))
  }
  it('over the bound (8 cpus: 8 * 70 min of cpu + 120 s setup = 72 min > 60) -> no target, the line says run it in CI', async () => {
    const { c } = await run({ neverLocal: never(8 * 70 * 60) })
    expect(c).toMatchObject({ kind: 'local', never: 'the whole suite' })
    if (c.kind !== 'local') throw new Error('sent')
    expect(c.reason).toBe('every target would take over 60 min (box: about 72 min); run the whole suite in CI (push the branch)')
  })
  it('CONTROL: under the bound (8 * 50 min of cpu + 120 s = 52 min) -> sent', async () => {
    expect((await run({ neverLocal: never(8 * 50 * 60) })).c).toMatchObject({ kind: 'remote', targets: [BOX] })
  })
  it("the target's setup is the p50 of its journal's targetWaitS", async () => {
    // 8 * 50 min of cpu + a 9 min setup = 59 min: under; a 12 min setup = 62 min: over
    expect((await run({ neverLocal: never(8 * 50 * 60) }, { setupS: () => 9 * 60 })).c.kind).toBe('remote')
    expect((await run({ neverLocal: never(8 * 50 * 60) }, { setupS: () => 12 * 60 })).c.kind).toBe('local')
  })
  it('neverLocalMaxMin moves the bound', async () => {
    expect((await run({ neverLocal: never(8 * 50 * 60), neverLocalMaxMin: 45 })).c.kind).toBe('local')
  })
  it('a target with no slot has no estimate: it takes the run', async () => {
    expect((await run({ targets: [BOX, PLAIN], neverLocal: never(8 * 70 * 60) })).c).toMatchObject({ kind: 'remote', targets: [PLAIN] })
  })
  it('no cpuSeconds (the plain string form) -> sent, and one line says no bound applies', async () => {
    const { c, said } = await run({ neverLocal: never() })
    expect(c).toMatchObject({ kind: 'remote', targets: [BOX] })
    expect(said).toEqual(['dvitest: neverLocal gave no cpuSeconds, so no time bound (neverLocalMaxMin) applies to this run'])
  })
  it('CONTROL: with cpuSeconds no such line', async () => {
    expect((await run({ neverLocal: never(60) })).said).toEqual([])
  })
})

describe('routeStart end to end: the state is read over the transport', () => {
  const VERSION = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'node_modules', 'vitest', 'package.json'), 'utf8')).version as string
  const goodBlob = () => JSON.stringify([['1', '3', '4', null, 1, '5'], VERSION, '/target/top/tests/b.test.mjs', ['6'], [], {}, { filepath: '2', projectName: '7' }, ''])
  let saved: { cwd: string; argv: string[]; env: NodeJS.ProcessEnv }
  let b: StubBroker
  beforeEach(async () => {
    saved = { cwd: process.cwd(), argv: process.argv, env: { ...process.env } }
    b = await stubBroker(join(tempDir(), 'b.sock'))
  })
  afterEach(async () => {
    await b.stop()
    process.chdir(saved.cwd)
    process.argv = saved.argv
    for (const k of Object.keys(process.env)) if (!(k in saved.env)) delete process.env[k]
    Object.assign(process.env, saved.env)
    vi.restoreAllMocks()
  })

  function setup(extra: Partial<RemoteOptions> = {}, own: Partial<Target> = {}, more: Target[] = []) {
    const dir = freshRemote()
    process.chdir(dir)
    process.argv = [process.execPath, join(dir, 'node_modules', 'vitest', 'vitest.mjs'), 'run']
    for (const k of ['DVITEST_ROLE', 'DVITEST_CHILD', 'DVITEST_QUEUE_HELD', 'DVITEST_LOCAL', 'DVITEST_TARGET', 'DVITEST_QUEUE_DIR', 'DVITEST_QUEUE_SLOTS']) delete process.env[k]
    process.env.DVITEST_CACHE_DIR = join(tempDir(), 'cache')
    const sent: string[] = []
    const scripts: string[] = []
    const probes: string[] = []
    const transport: Transport = {
      name: 'fake',
      async probe(t) {
        probes.push(t.name)
      },
      slotState: (_t, o) =>
        new Promise((resolve, reject) => {
          execFile(process.execPath, ['-e', SLOT_STATE_CLIENT, o.socket, String(o.answerMs)], { signal: o.signal }, (e, out, err) => (e === null ? resolve(out) : reject(new Error(err.trim() || 'no answer'))))
        }),
      async run(r: TransportRun) {
        sent.push(r.target.name)
        scripts.push(r.script)
        r.onStderr(Buffer.from(`dvitest: started ${r.run}\n`))
        return { code: 0, stdout: tarOf({ [`blob/${r.run}.json`]: goodBlob(), rc: '0\n', top: '/target/top', modules: JSON.stringify({ run: r.run, modules: [], own: [] }) }) }
      },
    }
    const target: Target = { name: 'box', transport, slot: { socket: b.path, cpus: 2, memoryMiB: 1024 }, wrap: ['/usr/local/bin/sandbox'], ...own }
    const queue = join(tempDir(), 'queue')
    const opts = { targets: [target, ...more.map((m) => ({ ...m, transport }))], queue: { dir: queue, budget: 1, pollMs: 50, maxWaitMs: 1500, heartbeatMs: 60_000 }, health: { answerMs: 1000, rerouteEveryMs: 100 }, ...extra } as RemoteOptions & Record<string, any>
    const root = dir
    const project = { name: '', config: {} }
    const specs = [{ moduleId: join(root, 'tests', 'b.test.mjs'), project }]
    const vitest = { version: VERSION, config: { watch: false, reporters: [] as unknown[], root } as Record<string, any> & { watch: boolean; reporters: unknown[]; root: string }, projects: [], globTestSpecifications: async () => [...specs] as never[], clearSpecificationsCache: () => {}, onClose: () => {} }
    const run = new QueueRun(vitest as never, opts, { out: () => {} } as never)
    const lines: string[] = []
    const write = process.stderr.write.bind(process.stderr)
    vi.spyOn(process.stderr, 'write').mockImplementation(((c: string | Uint8Array, ...rest: never[]) => (lines.push(String(c)), write(c, ...rest))) as never)
    const journal = join(queue, 'admits.jsonl')
    const rows = () => (existsSync(journal) ? readFileSync(journal, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
    return { start: (seams?: RouteSeams) => routeStart(vitest as never, opts, run, seams), sent, scripts, probes, lines, rows, run, vitest, opts }
  }

  it('DVITEST_TARGET names a slot target whose state has waiters 1: not sent, the line says why', async () => {
    b.answers.state = 'in_use=1 waiters=1 dvitest_in_use=0 limit=3'
    const s = setup()
    process.env.DVITEST_TARGET = 'box'
    await s.start()
    expect(s.sent).toEqual([])
    expect(b.requests.map((r) => r.line)).toEqual(['state'])
    expect(s.lines.join('')).toContain('dvitest: this run stays here — target "box" has no free slot (1 CI job waits for a slot)')
    s.run.close()
  })
  it('round 3, P2-5: DVITEST_TARGET names a slot target the policy refuses: refused, and no state read reaches it', async () => {
    const s = setup({ policy: (_specs: unknown, ctx: { target?: string }) => (ctx.target === 'box' ? { refuse: 'not on box' } : undefined) } as Partial<RemoteOptions>)
    process.env.DVITEST_TARGET = 'box'
    await expect(s.start()).rejects.toThrow('not on box')
    expect(b.requests).toEqual([])
    expect(s.sent).toEqual([])
    s.run.close()
  })
  it('round 3, P2-5: the auto route (a trait only the target has), the policy refuses it: refused, no state read', async () => {
    const s = setup({ route: 'auto', requires: { traits: ['gpu'] }, policy: (_specs: unknown, ctx: { target?: string }) => (ctx.target === 'box' ? { refuse: 'not on box' } : undefined) } as Partial<RemoteOptions>, { traits: ['gpu'] })
    await expect(s.start()).rejects.toThrow('not on box')
    expect(b.requests).toEqual([])
    expect(s.sent).toEqual([])
    s.run.close()
  })
  it('round 3, P2-5 CONTROL: the policy admits it: the state is read and the run is sent', async () => {
    const s = setup({ route: 'auto', requires: { traits: ['gpu'] }, policy: () => undefined } as Partial<RemoteOptions>, { traits: ['gpu'] })
    await s.start()
    expect(b.requests.map((r) => r.line)).toEqual(['state', 'state'])
    expect(s.sent).toEqual(['box'])
    s.run.close()
  })
  const refusing = (asked: string[], who: (t: string) => boolean) => (_specs: unknown, ctx: { target?: string }) => {
    asked.push(ctx.target ?? '')
    return who(ctx.target ?? '') ? { refuse: `not on ${ctx.target}` } : undefined
  }
  it('round 4, P2-1: [A refused, B busy]: A is left out (no state read), the run waits and asks B again; B frees: sent to B; one policy decision per target', async () => {
    const b2 = await stubBroker(join(tempDir(), 'b2.sock'), { state: 'in_use=1 waiters=1 dvitest_in_use=0 limit=3' })
    const asked: string[] = []
    const s = setup({ route: 'auto', neverLocal: () => 'the whole suite', policy: refusing(asked, (t) => t === 'box') } as Partial<RemoteOptions>, {}, [{ name: 'box2', slot: { socket: b2.path, cpus: 2, memoryMiB: 1024 }, wrap: ['/usr/local/bin/sandbox'] } as Target])
    const flip = setInterval(() => {
      if (b2.requests.length < 1) return
      b2.answers.state = 'in_use=1 waiters=0 dvitest_in_use=0 limit=3'
      clearInterval(flip)
    }, 5)
    try {
      await s.start()
      expect(b.requests, 'the refused target is never asked').toEqual([])
      expect(b2.requests.length).toBeGreaterThanOrEqual(2)
      expect(s.sent).toEqual(['box2'])
      expect(asked.filter((x) => x === 'box')).toHaveLength(1)
      expect(asked.filter((x) => x === 'box2')).toHaveLength(1)
    } finally {
      clearInterval(flip)
      await b2.stop()
      s.run.close()
    }
  })
  it('round 4, P2-1 CONTROL: every target refused: the run is refused, and no state read reaches either', async () => {
    const b2 = await stubBroker(join(tempDir(), 'b2.sock'))
    const asked: string[] = []
    const s = setup({ route: 'auto', neverLocal: () => 'the whole suite', policy: refusing(asked, () => true) } as Partial<RemoteOptions>, {}, [{ name: 'box2', slot: { socket: b2.path, cpus: 2, memoryMiB: 1024 }, wrap: ['/usr/local/bin/sandbox'] } as Target])
    try {
      await expect(s.start()).rejects.toThrow(/not on box/)
      expect(b.requests).toEqual([])
      expect(b2.requests).toEqual([])
      expect(s.sent).toEqual([])
    } finally {
      await b2.stop()
      s.run.close()
    }
  })
  it("round 4, P2-1: a policy still pending in the wait (the target was parked in the route) does not hold the wait past its bound, and no state read follows it", async () => {
    let askedAt = 0
    const s = setup({ route: 'auto', neverLocal: () => 'the whole suite', policy: (_specs: unknown, ctx: { target?: string }) => (ctx.target === 'box' ? ((askedAt = Date.now()), new Promise(() => {})) : undefined) } as Partial<RemoteOptions>)
    park(process.env.DVITEST_CACHE_DIR!, parkKey({ name: 'box', transport: { name: 'fake' } } as Target), Date.now() + 300)
    const t0 = Date.now()
    const e = await s.start().then(() => null, (x: Error) => x)
    const took = Date.now() - t0
    expect(askedAt, 'the policy was asked in the wait').toBeGreaterThan(0)
    expect(e?.message).toMatch(/^dvitest: this run never runs here/)
    // the wait's bound is 1.5 s; the policy's own bound is 5 s
    expect(took, `took ${took} ms`).toBeLessThan(3500)
    await new Promise((r) => setTimeout(r, Math.max(0, 6500 - (Date.now() - t0))))
    expect(b.requests, 'no state read after the policy answered').toEqual([])
    s.run.close()
  }, 20_000)
  it('round 4, P2-1: a Ctrl-C while a policy is pending in the wait ends it at once, and no state read follows', async () => {
    let askedAt = 0
    const s = setup({ route: 'auto', neverLocal: () => 'the whole suite', queue: { dir: join(tempDir(), 'q'), budget: 1, pollMs: 50, maxWaitMs: 20_000, heartbeatMs: 60_000 }, policy: (_specs: unknown, ctx: { target?: string }) => (ctx.target === 'box' ? ((askedAt = Date.now()), new Promise(() => {})) : undefined) } as Partial<RemoteOptions>)
    park(process.env.DVITEST_CACHE_DIR!, parkKey({ name: 'box', transport: { name: 'fake' } } as Target), Date.now() + 300)
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    const p = s.start()
    await waitFor(() => askedAt > 0, 10_000, 'the policy is asked in the wait')
    const t0 = Date.now()
    process.emit('SIGINT' as never)
    await p.then(() => null, () => null)
    expect(Date.now() - t0, 'ended at the Ctrl-C').toBeLessThan(1500)
    expect(exit).toHaveBeenCalledWith(130)
    await new Promise((r) => setTimeout(r, Math.max(0, 6000 - (Date.now() - askedAt))))
    expect(b.requests, 'no state read after the policy answered').toEqual([])
    s.run.close()
  }, 20_000)
  it('round 5, P2-1: [A preferred and refused; B busy]: the run WAITS for B, asks it again, and is sent to B once it frees; A is asked nothing', async () => {
    const b2 = await stubBroker(join(tempDir(), 'b2.sock'), { state: 'in_use=1 waiters=1 dvitest_in_use=0 limit=3' })
    const asked: string[] = []
    const s = setup({ route: 'auto', neverLocal: () => 'the whole suite', policy: refusing(asked, (t) => t === 'box') } as Partial<RemoteOptions>, { preferFiles: 1 }, [{ name: 'box2', slot: { socket: b2.path, cpus: 2, memoryMiB: 1024 }, wrap: ['/usr/local/bin/sandbox'] } as Target])
    const flip = setInterval(() => {
      if (b2.requests.length < 2) return
      b2.answers.state = 'in_use=1 waiters=0 dvitest_in_use=0 limit=3'
      clearInterval(flip)
    }, 5)
    try {
      await s.start()
      expect(b.requests, 'the refused target is never asked').toEqual([])
      expect(b2.requests.length, 'asked again in the wait').toBeGreaterThanOrEqual(3)
      expect(s.sent).toEqual(['box2'])
    } finally {
      clearInterval(flip)
      await b2.stop()
      s.run.close()
    }
  })
  it('round 5, P2-2: a parked target that comes back in the wait and is refused leaves the wait: with none left the run is refused at once, no state read', async () => {
    const b2 = await stubBroker(join(tempDir(), 'b2.sock'))
    const asked: string[] = []
    const s = setup({ route: 'auto', neverLocal: () => 'the whole suite', queue: { dir: join(tempDir(), 'q'), budget: 1, pollMs: 50, maxWaitMs: 15_000, heartbeatMs: 60_000 }, policy: refusing(asked, () => true) } as Partial<RemoteOptions>, {}, [{ name: 'box2', slot: { socket: b2.path, cpus: 2, memoryMiB: 1024 }, wrap: ['/usr/local/bin/sandbox'] } as Target])
    park(process.env.DVITEST_CACHE_DIR!, parkKey({ name: 'box', transport: { name: 'fake' } } as Target), Date.now() + 300)
    const t0 = Date.now()
    try {
      const e = await s.start().then(() => null, (x: Error) => x)
      const took = Date.now() - t0
      expect(asked, 'box was asked in the wait').toContain('box')
      expect(e?.message).toMatch(/not on box/)
      expect(took, `took ${took} ms (the wait's bound is 15 s)`).toBeLessThan(5000)
      expect(b.requests).toEqual([])
      expect(b2.requests).toEqual([])
      expect(s.sent).toEqual([])
    } finally {
      await b2.stop()
      s.run.close()
    }
  }, 30_000)
  it('round 5, P2-2 CONTROL: a parked target that comes back in the wait and is not refused: sent to it', async () => {
    const b2 = await stubBroker(join(tempDir(), 'b2.sock'))
    const asked: string[] = []
    const s = setup({ route: 'auto', neverLocal: () => 'the whole suite', queue: { dir: join(tempDir(), 'q'), budget: 1, pollMs: 50, maxWaitMs: 15_000, heartbeatMs: 60_000 }, policy: refusing(asked, (t) => t === 'box2') } as Partial<RemoteOptions>, {}, [{ name: 'box2', slot: { socket: b2.path, cpus: 2, memoryMiB: 1024 }, wrap: ['/usr/local/bin/sandbox'] } as Target])
    park(process.env.DVITEST_CACHE_DIR!, parkKey({ name: 'box', transport: { name: 'fake' } } as Target), Date.now() + 300)
    try {
      await s.start()
      expect(s.sent).toEqual(['box'])
      expect(b2.requests).toEqual([])
    } finally {
      await b2.stop()
      s.run.close()
    }
  }, 30_000)
  // A TARGET WITH NO SLOT: nothing is asked of it before the run is sent, so its policy is asked where
  // the run is sent, one target at a time (the first that admits takes the run, the next is not asked)
  const plain = { slot: undefined, wrap: undefined } as Partial<Target>
  it('the route, two targets with no slot, the first admits: only its policy is asked; sent there', async () => {
    const asked: string[] = []
    const s = setup({ route: 'auto', neverLocal: () => 'the whole suite', policy: refusing(asked, () => false) } as Partial<RemoteOptions>, plain, [{ name: 'box2' } as Target])
    try {
      await s.start()
      expect(asked).toEqual(['box'])
      expect(s.sent).toEqual(['box'])
    } finally {
      s.run.close()
    }
  })
  it('the wait, two targets with no slot (both parked, then back), the first admits: only its policy is asked; sent there', async () => {
    const asked: string[] = []
    const s = setup({ route: 'auto', neverLocal: () => 'the whole suite', queue: { dir: join(tempDir(), 'q'), budget: 1, pollMs: 50, maxWaitMs: 15_000, heartbeatMs: 60_000 }, policy: refusing(asked, () => false) } as Partial<RemoteOptions>, plain, [{ name: 'box2' } as Target])
    for (const name of ['box', 'box2']) park(process.env.DVITEST_CACHE_DIR!, parkKey({ name, transport: { name: 'fake' } } as Target), Date.now() + 300)
    try {
      await s.start()
      expect(asked).toEqual(['box'])
      expect(s.sent).toEqual(['box'])
    } finally {
      s.run.close()
    }
  }, 30_000)
  it('CONTROL: the wait, the first target with no slot refuses: the next is asked and takes the run', async () => {
    const asked: string[] = []
    const s = setup({ route: 'auto', neverLocal: () => 'the whole suite', queue: { dir: join(tempDir(), 'q'), budget: 1, pollMs: 50, maxWaitMs: 15_000, heartbeatMs: 60_000 }, policy: refusing(asked, (t) => t === 'box') } as Partial<RemoteOptions>, plain, [{ name: 'box2' } as Target])
    for (const name of ['box', 'box2']) park(process.env.DVITEST_CACHE_DIR!, parkKey({ name, transport: { name: 'fake' } } as Target), Date.now() + 300)
    try {
      await s.start()
      expect(asked).toEqual(['box', 'box2'])
      expect(s.sent).toEqual(['box2'])
    } finally {
      s.run.close()
    }
  }, 30_000)
  // THE TARGETS IN ORDER, one at a time: its policy (once per selection), then a slot target's state;
  // the first that takes the run ends the walk, so a later target is asked nothing
  const slotB = (b2: StubBroker) => ({ name: 'box2', slot: { socket: b2.path, cpus: 2, memoryMiB: 1024 }, wrap: ['/usr/local/bin/sandbox'] }) as Target
  it('[A no slot, refused; B slot, busy then free]: nothing is sent to A, the run is not refused, it waits and goes to B', async () => {
    const b2 = await stubBroker(join(tempDir(), 'b2.sock'), { state: 'in_use=1 waiters=1 dvitest_in_use=0 limit=3' })
    const asked: string[] = []
    const s = setup({ route: 'auto', neverLocal: () => 'the whole suite', queue: { dir: join(tempDir(), 'q'), budget: 1, pollMs: 50, maxWaitMs: 15_000, heartbeatMs: 60_000 }, policy: refusing(asked, (t) => t === 'box') } as Partial<RemoteOptions>, plain, [slotB(b2)])
    const flip = setInterval(() => {
      if (b2.requests.length < 1) return
      b2.answers.state = 'in_use=1 waiters=0 dvitest_in_use=0 limit=3'
      clearInterval(flip)
    }, 5)
    try {
      const e = await s.start().then(() => null, (x: Error) => x)
      expect(e, 'not refused').toBeNull()
      expect(s.probes).not.toContain('box')
      expect(s.sent).toEqual(['box2'])
      expect(asked.filter((x) => x === 'box'), 'one policy decision for A').toHaveLength(1)
    } finally {
      clearInterval(flip)
      await b2.stop()
      s.run.close()
    }
  }, 30_000)
  it('the wait: [A no slot, back from a park and refused; B slot, busy, free two reads later]: A is left out and the wait goes on to B', async () => {
    const b2 = await stubBroker(join(tempDir(), 'b2.sock'), { state: 'in_use=1 waiters=1 dvitest_in_use=0 limit=3' })
    let atRefusal = -1
    const s = setup({ route: 'auto', neverLocal: () => 'the whole suite', queue: { dir: join(tempDir(), 'q'), budget: 1, pollMs: 50, maxWaitMs: 15_000, heartbeatMs: 60_000 }, policy: (_specs: unknown, ctx: { target?: string }) => (ctx.target === 'box' ? ((atRefusal = b2.requests.length), { refuse: 'not on box' }) : undefined) } as Partial<RemoteOptions>, plain, [slotB(b2)])
    park(process.env.DVITEST_CACHE_DIR!, parkKey({ name: 'box', transport: { name: 'fake' } } as Target), Date.now() + 300)
    // B frees only after two reads that follow A's refusal: the wait's, never one remoteRun makes alone
    const flip = setInterval(() => {
      if (atRefusal < 0 || b2.requests.length < atRefusal + 2) return
      b2.answers.state = 'in_use=1 waiters=0 dvitest_in_use=0 limit=3'
      clearInterval(flip)
    }, 5)
    try {
      const e = await s.start().then(() => null, (x: Error) => x)
      expect(e, 'sent to B').toBeNull()
      expect(atRefusal, 'A was asked in the wait').toBeGreaterThanOrEqual(0)
      expect(s.sent).toEqual(['box2'])
    } finally {
      clearInterval(flip)
      await b2.stop()
      s.run.close()
    }
  }, 30_000)
  it('[A no slot, refused; B slot, refused]: the run is refused; nothing is sent, no state read', async () => {
    const b2 = await stubBroker(join(tempDir(), 'b2.sock'))
    const asked: string[] = []
    const s = setup({ route: 'auto', neverLocal: () => 'the whole suite', policy: refusing(asked, () => true) } as Partial<RemoteOptions>, plain, [slotB(b2)])
    try {
      await expect(s.start()).rejects.toThrow(/not on box/)
      expect(b2.requests).toEqual([])
      expect(s.probes).toEqual([])
      expect(s.sent).toEqual([])
    } finally {
      await b2.stop()
      s.run.close()
    }
  })
  it('CONTROL: [A no slot, admits; B slot, busy]: sent to A; A asked once, B asked nothing', async () => {
    const b2 = await stubBroker(join(tempDir(), 'b2.sock'), { state: 'in_use=1 waiters=1 dvitest_in_use=0 limit=3' })
    const asked: string[] = []
    const s = setup({ route: 'auto', neverLocal: () => 'the whole suite', policy: refusing(asked, () => false) } as Partial<RemoteOptions>, plain, [slotB(b2)])
    try {
      await s.start()
      expect(s.sent).toEqual(['box'])
      expect(asked).toEqual(['box'])
      expect(b2.requests).toEqual([])
    } finally {
      await b2.stop()
      s.run.close()
    }
  })
  it('round 5, P2-3: DVITEST_TARGET names a target the policy refuses, and the run is a --changed selection (it runs here anyway): it runs here, nothing is asked of the target', async () => {
    const asked: string[] = []
    const s = setup({ policy: refusing(asked, (t) => t === 'box') } as Partial<RemoteOptions>)
    process.env.DVITEST_TARGET = 'box'
    s.vitest.config.changed = 'HEAD'
    await s.start()
    expect(b.requests).toEqual([])
    expect(s.sent).toEqual([])
    expect(s.lines.join('')).toContain('--changed picks its files from this checkout, so it runs here')
    s.run.close()
    expect(s.rows().filter((r) => r.refused === true)).toEqual([])
  })
  it('round 6, P3(d): a policy that hangs in the wait does not hold the local slot back: the slot frees, the run takes it within a re-check', async () => {
    const t0 = Date.now()
    const q = join(tempDir(), 'q')
    const s = setup({ route: 'auto', queue: { dir: q, budget: 1, pollMs: 50, maxWaitMs: 15_000, heartbeatMs: 60_000 }, policy: (_specs: unknown, ctx: { target?: string }) => (ctx.target === 'box' ? new Promise(() => {}) : undefined) } as Partial<RemoteOptions>)
    // every local slot held: the one slot and the fast one
    const hs = [await holder('dvitest', q, { budget: 1 }), await holder('dvitest', q, { budget: 0, fast: true })]
    expect(hs.map((h) => h.answer.held)).toEqual([true, true])
    park(process.env.DVITEST_CACHE_DIR!, parkKey({ name: 'box', transport: { name: 'fake' } } as Target), Date.now() + 300)
    const freed = setTimeout(() => void Promise.all(hs.map((h) => kill(h))), 800)
    try {
      await s.start()
      const took = Date.now() - t0
      expect(took, `took ${took} ms (the slot freed at 800 ms; a re-check is 100 ms; the bound is 15 s)`).toBeLessThan(3000)
      expect(took, 'the run waited for the slot').toBeGreaterThanOrEqual(700)
      expect(s.lines.join(''), 'it waited').toContain('this run waits for a local slot or a target')
      expect(s.lines.join(''), 'then took the local slot').toContain('a local slot is free')
      expect(s.sent).toEqual([])
    } finally {
      clearTimeout(freed)
      await Promise.all(hs.map((h) => kill(h)))
      s.run.close()
    }
  }, 30_000)
  it('round 7, P2-2: a policy that has not answered when a wait round reads it, and refuses by the next read of that round: no state read, no probe, no run', async () => {
    // the policy's answer comes with the timer of the round's first read (the same 100 ms, made in the same turn)
    const s = setup({ route: 'auto', neverLocal: () => 'the whole suite', policy: (_specs: unknown, ctx: { target?: string }) => (ctx.target === 'box' ? new Promise((r) => setTimeout(() => r({ refuse: 'not on box' }), 100)) : undefined) } as Partial<RemoteOptions>)
    park(process.env.DVITEST_CACHE_DIR!, parkKey({ name: 'box', transport: { name: 'fake' } } as Target), Date.now() + 50)
    try {
      await expect(s.start()).rejects.toThrow(/not on box/)
      expect(b.requests, 'no state read').toEqual([])
      expect(s.probes, 'no probe').toEqual([])
      expect(s.sent, 'no run').toEqual([])
    } finally {
      s.run.close()
    }
  }, 20_000)
  it('round 7, P2-2: a policy that has not answered at a round\'s read (it answers between two rounds) and then refuses: that round asks nothing of the target, the next takes it out; no state read, no probe, no run', async () => {
    const s = setup({ route: 'auto', neverLocal: () => 'the whole suite', policy: (_specs: unknown, ctx: { target?: string }) => (ctx.target === 'box' ? new Promise((r) => setTimeout(() => r({ refuse: 'not on box' }), 150)) : undefined) } as Partial<RemoteOptions>)
    park(process.env.DVITEST_CACHE_DIR!, parkKey({ name: 'box', transport: { name: 'fake' } } as Target), Date.now() + 50)
    try {
      await expect(s.start()).rejects.toThrow(/not on box/)
      expect(b.requests, 'no state read').toEqual([])
      expect(s.probes, 'no probe').toEqual([])
      expect(s.sent, 'no run').toEqual([])
    } finally {
      s.run.close()
    }
  }, 20_000)
  const BOX = { name: 'box', transport: { name: 'fake' } } as Target
  const healthNow = () => targetStates([BOX], process.env)[0]!.health
  const seedOk = () => noteHealth(process.env.DVITEST_CACHE_DIR!, parkKey(BOX), true, 1_000)
  it('RH1: a broker that does not answer at the route\'s read: a failure; a second start moves at and keeps since', async () => {
    b.answers.state = '(hang)'
    const s = setup()
    seedOk()
    process.env.DVITEST_TARGET = 'box'
    try {
      await s.start()
      const first = healthNow()
      expect(first).toMatchObject({ ok: false, reason: 'the slot broker did not answer' })
      await new Promise((r) => setTimeout(r, 20))
      await s.start()
      const second = healthNow() as { at: string; since: string }
      expect(second.since).toBe((first as { since: string }).since)
      expect(second.at > (first as { at: string }).at).toBe(true)
      expect(s.sent).toEqual([])
    } finally {
      s.run.close()
    }
  }, 20_000)
  it('RH2: an answer that cannot be read: a failure with its own reason', async () => {
    b.answers.state = 'what'
    const s = setup()
    seedOk()
    process.env.DVITEST_TARGET = 'box'
    try {
      await s.start()
      expect(healthNow()).toMatchObject({ ok: false, reason: "the slot broker's answer cannot be read" })
    } finally {
      s.run.close()
    }
  })
  it('RH3: busy leaves health as it was', async () => {
    b.answers.state = 'in_use=1 waiters=1 dvitest_in_use=0 limit=3'
    const s = setup()
    seedOk()
    process.env.DVITEST_TARGET = 'box'
    try {
      await s.start()
      expect(b.requests.length).toBeGreaterThan(0)
      expect(healthNow()).toEqual({ ok: true, at: new Date(1_000).toISOString() })
    } finally {
      s.run.close()
    }
  })
  /** From the `n`th state request on, the broker answers `line`. */
  const fromRequest = (n: number, line: string) => {
    const push = b.requests.push.bind(b.requests)
    b.requests.push = (...x) => {
      const k = push(...x)
      if (k >= n) b.answers.state = line
      return k
    }
  }
  it('RH5: free at the route, then an answer that cannot be read before the attempt: the seeded ok is replaced', async () => {
    const s = setup()
    seedOk()
    process.env.DVITEST_TARGET = 'box'
    fromRequest(2, 'state v2 in_use=1')
    try {
      await s.start()
      expect(b.requests.map((r) => r.line)).toEqual(['state', 'state'])
      expect(s.sent).toEqual([])
      expect(healthNow()).toMatchObject({ ok: false, reason: "the slot broker's answer cannot be read" })
    } finally {
      s.run.close()
    }
  })
  it('RH6: a wait read that is not cut and gets an answer that cannot be read: the seeded ok is replaced', async () => {
    b.answers.state = 'error what'
    const s = setup({ route: 'auto', neverLocal: () => 'the whole suite', queue: { dir: join(tempDir(), 'q'), budget: 1, pollMs: 50, maxWaitMs: 1500, heartbeatMs: 60_000 }, health: { answerMs: 200, rerouteEveryMs: 300 } } as Partial<RemoteOptions>)
    seedOk()
    park(process.env.DVITEST_CACHE_DIR!, parkKey(BOX), Date.now() + 300)
    try {
      await s.start().then(
        () => null,
        (x: Error) => x,
      )
      expect(b.requests.length, 'the wait read the broker').toBeGreaterThanOrEqual(1)
      expect(s.sent).toEqual([])
      expect(healthNow()).toMatchObject({ ok: false, reason: "the slot broker's answer cannot be read" })
    } finally {
      s.run.close()
    }
  }, 20_000)
  it('RH4: reads in the wait that the wait cut at its interval leave health as it was', async () => {
    b.answers.state = '(hang)'
    const s = setup({ route: 'auto', neverLocal: () => 'the whole suite', queue: { dir: join(tempDir(), 'q'), budget: 1, pollMs: 50, maxWaitMs: 2000, heartbeatMs: 60_000 }, health: { answerMs: 1000, rerouteEveryMs: 300 } } as Partial<RemoteOptions>)
    seedOk()
    park(process.env.DVITEST_CACHE_DIR!, parkKey(BOX), Date.now() + 300)
    try {
      await s.start().then(
        () => null,
        (x: Error) => x,
      )
      expect(b.requests.length, 'the wait read the broker').toBeGreaterThanOrEqual(2)
      expect(healthNow()).toEqual({ ok: true, at: new Date(1_000).toISOString() })
    } finally {
      s.run.close()
    }
  }, 20_000)
  it('round 7, P3(a): a broker that never answers, in the wait: each read is cut at one re-check interval, and the next starts at least one interval after it ended', async () => {
    b.answers.state = '(hang)'
    const s = setup({ route: 'auto', neverLocal: () => 'the whole suite', queue: { dir: join(tempDir(), 'q'), budget: 1, pollMs: 50, maxWaitMs: 4000, heartbeatMs: 60_000 }, health: { answerMs: 1000, rerouteEveryMs: 300 } } as Partial<RemoteOptions>)
    park(process.env.DVITEST_CACHE_DIR!, parkKey({ name: 'box', transport: { name: 'fake' } } as Target), Date.now() + 300)
    try {
      await s.start().then(
        () => null,
        (x: Error) => x,
      )
      await waitFor(() => b.ends.length >= b.requests.length, 5000, 'every read ended')
      const reads = b.requests.map((q, k) => ({ at: q.at, end: b.ends[k]!.at }))
      expect(reads.length, 'the wait read the broker more than once').toBeGreaterThanOrEqual(3)
      for (const r of reads) expect(r.end - r.at, `a read of ${r.end - r.at} ms (the interval is 300 ms)`).toBeLessThan(500)
      for (let k = 1; k < reads.length; k++) expect(reads[k]!.at - reads[k - 1]!.end, `${reads[k]!.at - reads[k - 1]!.end} ms between two reads`).toBeGreaterThanOrEqual(250)
    } finally {
      s.run.close()
    }
  }, 30_000)
  it('round 7, P3(a): a broker that never answers does not hold back a local slot that frees: the run takes it within one interval', async () => {
    b.answers.state = '(hang)'
    const q = join(tempDir(), 'q')
    const s = setup({ route: 'auto', queue: { dir: q, budget: 1, pollMs: 50, maxWaitMs: 15_000, heartbeatMs: 60_000 }, health: { answerMs: 3000, rerouteEveryMs: 300 } } as Partial<RemoteOptions>)
    const hs = [await holder('dvitest', q, { budget: 1 }), await holder('dvitest', q, { budget: 0, fast: true })]
    expect(hs.map((h) => h.answer.held)).toEqual([true, true])
    park(process.env.DVITEST_CACHE_DIR!, parkKey({ name: 'box', transport: { name: 'fake' } } as Target), Date.now() + 300)
    // the slot frees just after a round's read began: the next look is that round's end, not the next round
    let freedAt = 0
    const freeing = setInterval(() => {
      if (freedAt > 0 || b.requests.length < 2) return
      freedAt = Date.now()
      void Promise.all(hs.map((h) => kill(h)))
    }, 5)
    try {
      await s.start()
      const took = Date.now() - freedAt
      expect(freedAt, 'the slot was freed in the wait').toBeGreaterThan(0)
      expect(took, `taken ${took} ms after it freed (the interval is 300 ms; a read may last 3 s)`).toBeLessThan(450)
      expect(s.lines.join(''), 'then took the local slot').toContain('a local slot is free')
      expect(s.sent).toEqual([])
    } finally {
      clearInterval(freeing)
      await Promise.all(hs.map((h) => kill(h)))
      s.run.close()
    }
  }, 30_000)
  it('round 8, P3: a local slot that frees while the broker\'s answer (free) is on its way wins: the run takes the local slot, nothing is sent', async () => {
    b.answers.state = '(after 400) in_use=1 waiters=0 dvitest_in_use=0 limit=3'
    const q = join(tempDir(), 'q')
    const s = setup({ route: 'auto', queue: { dir: q, budget: 1, pollMs: 50, maxWaitMs: 15_000, heartbeatMs: 60_000 }, health: { answerMs: 3000, rerouteEveryMs: 1000 } } as Partial<RemoteOptions>)
    const hs = [await holder('dvitest', q, { budget: 1 }), await holder('dvitest', q, { budget: 0, fast: true })]
    expect(hs.map((h) => h.answer.held)).toEqual([true, true])
    park(process.env.DVITEST_CACHE_DIR!, parkKey({ name: 'box', transport: { name: 'fake' } } as Target), Date.now() + 300)
    // the slot frees as the broker is asked: its answer comes 400 ms later
    let freed = false
    const freeing = setInterval(() => {
      if (freed || b.requests.length < 1) return
      freed = true
      void Promise.all(hs.map((h) => kill(h)))
    }, 5)
    try {
      await s.start()
      expect(freed, 'the slot freed during the read').toBe(true)
      expect(s.sent, 'nothing sent').toEqual([])
      expect(s.lines.join(''), 'it took the local slot').toContain('a local slot is free')
    } finally {
      clearInterval(freeing)
      await Promise.all(hs.map((h) => kill(h)))
      s.run.close()
    }
  }, 30_000)
  it('round 9, S4: with a clock that stands still across the broker read, a local slot that frees during the read still wins: nothing is sent', async () => {
    b.answers.state = '(after 400) in_use=1 waiters=0 dvitest_in_use=0 limit=3'
    const q = join(tempDir(), 'q')
    const s = setup({ route: 'auto', queue: { dir: q, budget: 1, pollMs: 50, maxWaitMs: 15_000, heartbeatMs: 60_000 }, health: { answerMs: 3000, rerouteEveryMs: 1000 } } as Partial<RemoteOptions>)
    const hs = [await holder('dvitest', q, { budget: 1 }), await holder('dvitest', q, { budget: 0, fast: true })]
    expect(hs.map((h) => h.answer.held)).toEqual([true, true])
    // THE CLOCK moves only in the wait's sleeps: a round, the broker read in it too, sees one time
    let virt = Date.now()
    park(process.env.DVITEST_CACHE_DIR!, parkKey({ name: 'box', transport: { name: 'fake' } } as Target), virt + 300)
    let freed = false
    const freeing = setInterval(() => {
      if (freed || b.requests.length < 1) return
      freed = true
      void Promise.all(hs.map((h) => kill(h)))
    }, 5)
    try {
      await s.start({ now: () => virt, sleep: async (ms) => ((virt += ms), await new Promise((r) => setTimeout(r, 20))) })
      expect(freed, 'the slot freed during the read').toBe(true)
      expect(s.sent, 'nothing sent').toEqual([])
      expect(s.lines.join(''), 'it took the local slot').toContain('a local slot is free')
    } finally {
      clearInterval(freeing)
      await Promise.all(hs.map((h) => kill(h)))
      s.run.close()
    }
  }, 30_000)
  it('CONTROL: waiters 0 and a free slot: sent', async () => {
    const s = setup()
    process.env.DVITEST_TARGET = 'box'
    await s.start()
    expect(s.sent).toEqual(['box'])
    s.run.close()
  })
  it('the attempt reads the state again after the route: waiters by then -> nothing sent', async () => {
    const s = setup()
    process.env.DVITEST_TARGET = 'box'
    const flip = setInterval(() => {
      if (b.requests.length < 1) return
      b.answers.state = 'in_use=1 waiters=1 dvitest_in_use=0 limit=3'
      clearInterval(flip)
    }, 2)
    await s.start()
    clearInterval(flip)
    expect(b.requests.map((r) => r.line)).toEqual(['state', 'state'])
    expect(s.sent).toEqual([])
    s.run.close()
  })
  it("a Ctrl-C during the attempt's own state read ends the start at once, nothing sent", async () => {
    const s = setup({ health: { answerMs: 5000 } } as Partial<RemoteOptions>)
    process.env.DVITEST_TARGET = 'box'
    // the route's read answers free; the attempt's own read hangs
    const flip = setInterval(() => {
      if (b.requests.length < 1) return
      b.answers.state = '(hang)'
      clearInterval(flip)
    }, 2)
    const p = s.start()
    await waitFor(() => b.requests.length >= 2, 10_000, 'the attempt asks')
    // Ctrl-C: the run's own signal handler (no real signal; the stopped run's exit is caught)
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    const t0 = Date.now()
    process.emit('SIGINT' as never)
    await p.then(() => null, () => null)
    const took = Date.now() - t0
    exit.mockRestore()
    s.run.close()
    clearInterval(flip)
    expect(took, 'ended at the Ctrl-C').toBeLessThan(1500)
    expect(s.sent).toEqual([])
  })
  it("the script sent runs in the slot's scope, with leaseMaxMin's bound", async () => {
    const s = setup({ leaseMaxMin: 2 })
    process.env.DVITEST_TARGET = 'box'
    await s.start()
    expect(s.scripts).toHaveLength(1)
    expect(s.scripts[0]).toContain('--unit "dvt-$SID" -p CPUQuota=200% -p MemoryMax=1024M')
    expect(s.scripts[0]).toContain('-p RuntimeMaxSec=120000ms')
    s.run.close()
  })
  it("the script sent puts the target's wrap in front of the tests", async () => {
    const s = setup({}, { wrap: ['/usr/local/bin/sandbox', '--ro'] })
    process.env.DVITEST_TARGET = 'box'
    await s.start()
    expect(s.scripts[0]).toContain(`need DVT_WRAP /usr/local/bin/sandbox `)
    expect(s.scripts[0]).toMatch(/"\$DVT_WRAP" --ro env .*PATH="\$DVT_RUNPATH" DVITEST_ROLE=target .*node /)
    s.run.close()
  })
  it('CONTROL: leaseMaxMin unset: 90 min', async () => {
    const s = setup()
    process.env.DVITEST_TARGET = 'box'
    await s.start()
    expect(s.scripts[0]).toContain('-p RuntimeMaxSec=5400000ms')
    s.run.close()
  })
  it('no answer: not sent', async () => {
    b.answers.state = '(hang)'
    const s = setup()
    process.env.DVITEST_TARGET = 'box'
    await s.start()
    expect(s.sent).toEqual([])
    expect(s.lines.join('')).toMatch(/target "box" has no free slot \(the slot broker did not answer/)
    s.run.close()
  })
  it('a neverLocal run waits while the slot is busy, asks again each re-check, and is sent once it frees', async () => {
    b.answers.state = 'in_use=3 waiters=0 dvitest_in_use=0 limit=3'
    const s = setup({ route: 'auto', neverLocal: () => 'the whole suite' })
    // the slot frees once the route and the wait's first re-check have both found it busy
    const flip = setInterval(() => {
      if (b.requests.length < 2) return
      b.answers.state = 'in_use=2 waiters=0 dvitest_in_use=0 limit=3'
      clearInterval(flip)
    }, 10)
    await s.start()
    expect(s.sent).toEqual(['box'])
    expect(b.requests.length, 'the state was asked again in the wait').toBeGreaterThan(2)
    s.run.close()
  })
  it("several silent slot brokers cannot stretch the wait past its bound: the probes run together, cut at the bound", async () => {
    b.answers.state = '(hang)'
    const more = [await stubBroker(join(tempDir(), 'b3.sock'), { state: '(hang)' }), await stubBroker(join(tempDir(), 'b4.sock'), { state: '(hang)' })]
    const wrap = ['/usr/local/bin/sandbox']
    const s = setup({ route: 'auto', neverLocal: () => 'the whole suite' }, {}, more.map((x, k) => ({ name: `box${k + 3}`, slot: { socket: x.path, cpus: 2, memoryMiB: 1024 }, wrap }) as Target))
    try {
      const t0 = Date.now()
      const e = await s.start().then(() => null, (x: Error) => x)
      const took = Date.now() - t0
      expect(e?.message).toMatch(/^dvitest: this run never runs here/)
      expect(s.sent).toEqual([])
      // THE ASKS OVERLAP: each broker's first request came before the first ask's answerMs (1 s) ended
      const firsts = [b, ...more].map((x) => x.requests[0]?.at)
      expect(firsts.every((at) => at !== undefined), 'each broker was asked').toBe(true)
      const first = Math.min(...(firsts as number[]))
      for (const at of firsts as number[]) expect(at - first).toBeLessThan(1000)
      // one by one it would be 3 x 1 s in the route and 3 x the rest in the wait: a loose bound
      expect(took, `took ${took} ms`).toBeLessThan(8000)
    } finally {
      for (const x of more) await x.stop()
      s.run.close()
    }
  })
  it("a close during the wait's probe ends the wait at once, not after the probe's answerMs", async () => {
    b.answers.state = 'in_use=3 waiters=0 dvitest_in_use=0 limit=3'
    const s = setup({ route: 'auto', neverLocal: () => 'the whole suite', health: { answerMs: 5000, rerouteEveryMs: 100 }, queue: { dir: join(tempDir(), 'q'), budget: 1, pollMs: 50, maxWaitMs: 20_000, heartbeatMs: 60_000 } } as Partial<RemoteOptions>)
    const flip = setInterval(() => {
      if (b.requests.length < 1) return
      b.answers.state = '(hang)'
      clearInterval(flip)
    }, 5)
    const p = s.start()
    // the route's ask answered busy; the wait's first re-check now hangs
    await waitFor(() => b.requests.length >= 2, 10_000, 'the wait asks')
    const t0 = Date.now()
    s.run.close()
    await p.then(() => null, () => null)
    expect(Date.now() - t0, 'ended at the close').toBeLessThan(1500)
    expect(s.sent).toEqual([])
  })
  // A RUN THE ROUTE SENT AT ONCE that finds the slot taken at the send: the broker answers the nth
  // `state` request with seq[n-1] (the last repeats), set as the request is logged, before the
  // answer: so the route reads it free, the attempt reads it as `seq[1]`, and the wait reads the rest
  const sequence = (seq: string[]) => {
    b.answers.state = seq[0]!
    const push = b.requests.push.bind(b.requests)
    b.requests.push = (...x) => {
      const k = push(...x)
      b.answers.state = seq[Math.min(k - 1, seq.length - 1)]!
      return k
    }
    return () => {
      b.requests.push = push
    }
  }
  const FREE = 'in_use=0 waiters=0 dvitest_in_use=0 limit=1'
  const TAKEN = 'in_use=1 waiters=0 dvitest_in_use=0 limit=1'
  it('busy at the send, with time left: the run waits again, reads the state again, and is sent once the slot frees', async () => {
    const s = setup({ route: 'auto', requires: { traits: ['gpu'] } } as Partial<RemoteOptions>, { traits: ['gpu'] })
    // the bound counts from the route's decision, and each state read starts a node: room for three reads
    s.opts.queue.maxWaitMs = 15_000
    const stop = sequence([FREE, TAKEN, TAKEN, FREE])
    try {
      await s.start()
    } finally {
      stop()
    }
    expect(s.sent).toEqual(['box'])
    expect(b.requests.filter((r) => r.line === 'state').length, 'the state was asked again in the wait').toBeGreaterThan(2)
    const out = s.lines.join('')
    expect(out).toContain('dvitest: target "box" has no free slot (every slot is in use (1 of 1)) — no target is left to try')
    expect(out).toContain('dvitest: target "box" has a free slot — this run goes there')
    expect(out, 'a run that waits again never says it runs here').not.toMatch(/running here/)
    s.run.close()
  })
  it('CONTROL: the broker does not answer at the send: not full, so the run does not wait for the target, and nothing is sent', async () => {
    const s = setup({ route: 'auto', requires: { traits: ['gpu'] } } as Partial<RemoteOptions>, { traits: ['gpu'] })
    const stop = sequence([FREE, '', FREE])
    try {
      await s.start().catch(() => {})
    } finally {
      stop()
    }
    expect(s.sent).toEqual([])
    expect(b.requests.filter((r) => r.line === 'state').length, 'no wait read').toBe(2)
    expect(s.lines.join('')).toMatch(/dvitest: target "box" has no free slot \(the slot broker did not answer[^)]*\)\) — running here/)
    s.run.close()
  })
  it('CONTROL: busy at the send with the wait\'s bound spent: the run does not wait again, and nothing is sent', async () => {
    const s = setup({ route: 'auto', requires: { traits: ['gpu'] } } as Partial<RemoteOptions>, { traits: ['gpu'] })
    // a bound of 1 ms is spent by the time of the send
    s.opts.queue.maxWaitMs = 1
    const stop = sequence([FREE, TAKEN, FREE])
    try {
      await s.start().catch(() => {})
    } finally {
      stop()
    }
    expect(s.sent).toEqual([])
    expect(b.requests.filter((r) => r.line === 'state').length, 'no wait read').toBe(2)
    expect(s.lines.join('')).toContain('dvitest: this run stays here — no target could start the run')
    expect(s.lines.join(''), 'the skip line does not promise a wait').toContain('dvitest: target "box" has no free slot (every slot is in use (1 of 1)) — running here')
    s.run.close()
  })
  it('a LIMITED slot target whose slot was taken at the send: the wait takes it once the slot frees and says "has a free slot", not "has room under its limit"', async () => {
    const s = setup({ route: 'auto', requires: { traits: ['gpu'] } } as Partial<RemoteOptions>, { traits: ['gpu'] })
    Object.defineProperty(s.opts, MACHINE_LIMITS, { value: Object.freeze({ box: 2 }), enumerable: true })
    s.opts.queue.maxWaitMs = 15_000
    const stop = sequence([FREE, TAKEN, TAKEN, FREE])
    try {
      await s.start()
    } finally {
      stop()
    }
    expect(s.sent).toEqual(['box'])
    const out = s.lines.join('')
    expect(out).toContain('dvitest: target "box" has a free slot — this run goes there')
    expect(out).not.toContain('has room under its limit')
    s.run.close()
  })
  it('CONTROL: still busy at the bound -> the start fails with the never-runs-here line', async () => {
    b.answers.state = 'in_use=3 waiters=0 dvitest_in_use=0 limit=3'
    const s = setup({ route: 'auto', neverLocal: () => 'the whole suite' })
    const e = await s.start().then(() => null, (x: Error) => x)
    expect(s.sent).toEqual([])
    expect(e?.message).toMatch(/^dvitest: this run never runs here \(the whole suite\), and no target takes it \(no target has a free slot \(box: every slot is in use \(3 of 3\)\), and none came back in \d+s\)$/)
    s.run.close()
  })
})

describe('round 6, P2-1: the other targets of a preferred target the policy refused', () => {
  const shape: RunShape = { watch: false, ui: false, update: false, coverage: false, mergeReports: false, standalone: false, browser: false, blobReporter: false, command: 'run' }
  const slotTarget = (name: string, extra: Partial<Target> = {}) => ({ name, transport: 'ssh', host: 'example-host', slot: { socket: '/run/broker.sock', cpus: 2, memoryMiB: 1024 }, ...extra }) as Target
  const deps = (log: string[], refuse: (n: string) => boolean, busy: (n: string) => boolean): RouteDeps => ({
    env: {},
    localTraits: [process.platform, process.arch],
    localSlotFree: async () => false,
    isParked: () => false,
    files: async () => ['/top/a.test.ts'],
    claim: () => true,
    refuse: async (t) => (log.push(`policy ${t.name}`), refuse(t.name) ? `not on ${t.name}` : null),
    admit: async (t) => (log.push(`state ${t.name}`), busy(t.name) ? '1 CI job waits for a slot' : null),
  })
  it('every other target refused too: no state is read of any, and the run is refused', async () => {
    const log: string[] = []
    const c = await chooseRoute({ route: 'auto', targets: [slotTarget('a', { preferFiles: 1 }), slotTarget('b'), slotTarget('c')] }, shape, deps(log, () => true, () => false))
    expect(log.filter((l) => l.startsWith('state'))).toEqual([])
    expect(c).toMatchObject({ kind: 'refused' })
  })
  it('a permitted other target is asked its policy before its state; busy, it stays one the wait waits for', async () => {
    const log: string[] = []
    const c = await chooseRoute({ route: 'auto', targets: [slotTarget('a', { preferFiles: 1 }), slotTarget('b')] }, shape, deps(log, (n) => n === 'a', () => true))
    expect(log.indexOf('policy b'), log.join(', ')).toBeGreaterThanOrEqual(0)
    expect(log.indexOf('policy b'), log.join(', ')).toBeLessThan(log.indexOf('state b'))
    expect(log).not.toContain('state a')
    expect(c).toMatchObject({ kind: 'local', fit: [expect.objectContaining({ name: 'b' })] })
  })
  it('CONTROL: a permitted other target that is free: sent there', async () => {
    const log: string[] = []
    const c = await chooseRoute({ route: 'auto', targets: [slotTarget('a', { preferFiles: 1 }), slotTarget('b')] }, shape, deps(log, (n) => n === 'a', () => false))
    expect(c).toMatchObject({ kind: 'remote', targets: [expect.objectContaining({ name: 'b' })] })
  })
})
