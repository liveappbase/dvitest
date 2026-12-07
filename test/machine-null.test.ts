// Pins `null` AS NOT SET, as 0.2.1 read it: a target's `env: null`, `traits: null` and
// `history: null`, and the project's `requires.traits: null`, load (checkRemoteOptions, and the
// machine file for the target keys) and behave as the key left out:
// - env: null -> the run's NAME=VALUE pairs are those of a target with no env (targetEnv).
// - traits: null -> the target has no traits: a run that needs one stays here naming it; a run
//   that needs none goes to it (chooseRoute).
// - history: null -> history stays on: the transport gets the run's history (remoteRun);
//   only `false` turns it off.
// - requires.traits: null -> the run needs no trait (chooseRoute).
// CONTROL: a wrong non-null type is still refused (traits 5, env 5, history 'yes', requires.traits 5).
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { checkRemoteOptions, targetEnv } from '../src/remote/config.js'
import { readMachineFile } from '../src/remote/machine.js'
import { chooseRoute, type RouteDeps, type RunShape } from '../src/remote/route.js'
import { remoteRun, type RemoteDeps, type RemoteInput } from '../src/remote/run.js'
import type { RemoteOptions, Target, Transport, TransportRun } from '../src/remote/types.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'

afterAll(cleanupFixtures)

const BOX = { name: 'box', transport: 'ssh', host: 'example-host' } as const
const withKey = (k: string, v: unknown): Target => ({ ...BOX, [k]: v }) as unknown as Target

const shape: RunShape = { watch: false, ui: false, update: false, coverage: false, mergeReports: false, standalone: false, browser: false, blobReporter: false, command: 'run' }
const deps: RouteDeps = { env: {}, localTraits: ['darwin', 'arm64'], localSlotFree: async () => false, isParked: () => false, files: async () => ['/top/a.test.ts'] }

function machineFile(targets: unknown[]): string {
  const f = join(tempDir(), 'targets.json')
  writeFileSync(f, JSON.stringify({ targets }), { mode: 0o600 })
  return f
}

describe('null loads as not set', () => {
  for (const k of ['env', 'traits', 'history']) {
    it(`a project target with ${k}: null loads`, () => {
      expect(() => checkRemoteOptions({ targets: [withKey(k, null)] })).not.toThrow()
    })
    it(`a machine file target with ${k}: null is read`, () => {
      const r = readMachineFile({ DVITEST_TARGETS_FILE: machineFile([{ ...BOX, [k]: null }]) })
      expect(r.problem).toBeNull()
      expect(r.targets.map((t) => t.name)).toEqual(['box'])
    })
  }
  it('requires.traits: null loads', () => {
    expect(() => checkRemoteOptions({ targets: [BOX], requires: { traits: null as never } })).not.toThrow()
  })
  const wrong: [string, RemoteOptions, RegExp][] = [
    ['traits 5', { targets: [withKey('traits', 5)] }, /traits must be a list of words/],
    ['env 5', { targets: [withKey('env', 5)] }, /env must be an object/],
    ["history 'yes'", { targets: [withKey('history', 'yes')] }, /history must be true or false/],
    ['requires.traits 5', { targets: [BOX], requires: { traits: 5 as never } }, /requires\.traits must be a list of words/],
  ]
  for (const [what, o, why] of wrong) {
    it(`CONTROL: ${what} is still refused`, () => {
      expect(() => checkRemoteOptions(o)).toThrow(why)
    })
  }
})

describe('null behaves as not set', () => {
  it('env: null -> the same pairs as no env', () => {
    const here = { CI: 'true', NODE_ENV: 'test' }
    expect(targetEnv({}, withKey('env', null), here)).toEqual(targetEnv({}, BOX, here))
  })
  it('traits: null -> no traits: a run that needs one stays here naming it; one that needs none goes', async () => {
    const t = withKey('traits', null)
    expect(await chooseRoute({ route: 'auto', targets: [t], requires: { traits: ['linux'] } }, shape, deps)).toMatchObject({ kind: 'local', stay: 'traits: linux' })
    expect(await chooseRoute({ route: 'auto', targets: [t] }, shape, deps)).toMatchObject({ kind: 'remote', targets: [{ name: 'box' }] })
  })
  it('requires.traits: null -> the run needs no trait', async () => {
    expect(await chooseRoute({ route: 'auto', targets: [BOX], requires: { traits: null as never } }, shape, deps)).toMatchObject({ kind: 'remote', targets: [{ name: 'box' }] })
  })
  it('history: null -> history stays on: the transport gets the run history; CONTROL: false turns it off', async () => {
    const history = { head: 'a'.repeat(40), base: null, repo: '/local/store' }
    const sent = async (t: Target) => {
      let got: TransportRun['history'] | undefined
      const tr: Transport = {
        name: 'fake',
        async probe() {},
        async run(r) {
          got = r.history
          return { code: 1, stdout: Buffer.alloc(0) }
        },
      }
      const i: RemoteInput = {
        opts: { targets: [t], health: { answerMs: 60_000, parkMs: 60_000 } },
        targets: [t],
        top: '/local/top',
        cwd: '/local/top',
        run: 'r1',
        script: () => 'true',
        expected: [],
        history,
        gitDir: () => '/g',
        localVersion: '5.1.2',
        into: tempDir(),
        send: { dir: '/local/stage', files: [] },
      }
      const d: RemoteDeps = { out: () => {}, stderr: () => {}, transportFor: () => tr, isParked: () => false, park: () => {}, now: () => 0, signal: new AbortController().signal, ask: async () => ({ fields: {} }) }
      await remoteRun(i, d)
      return got
    }
    expect(await sent(withKey('history', null))).toEqual(history)
    expect(await sent(BOX)).toEqual(history)
    expect(await sent(withKey('history', false))).toBeNull()
  })
})
