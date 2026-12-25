// Pins how a tool reads what this dvitest has and what a dvitest() resolved:
// - REMOTE_FEATURES names the remote options this dvitest has, so a config can use one only when
//   the installed dvitest has it.
// - readResolved(plugin) is the supported read of what a dvitest() resolved: the route, each
//   target's name, maxFiles, paused and where it came from (project or machine file), the machine
//   file, and whether install, traitsFor and localOnly are set. CONTROL: an object that is not a
//   dvitest() gives null; a dvitest() with no options gives the defaults.
// - A config error is said as in 0.2.1: `targets: [null]` gives "a target needs a name" (with and
//   without machineTargets), not a TypeError from building what dvitest() resolved.
import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { dvitest, readResolved, REMOTE_FEATURES } from '../src/index.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'

afterAll(cleanupFixtures)
afterEach(() => vi.unstubAllEnvs())

function machineFile(content: string): string {
  const f = join(tempDir(), 'targets.json')
  writeFileSync(f, content)
  chmodSync(f, 0o600)
  return f
}
const TWO = JSON.stringify({
  targets: [
    { name: 'box', transport: 'ssh', host: 'example-host', traits: ['linux', 'x64'], maxFiles: 10 },
    { name: 'other', transport: 'rtest', host: 'example-host-2', traits: ['darwin'], paused: true },
  ],
})

describe('REMOTE_FEATURES', () => {
  it('names the remote options this dvitest has', () => {
    expect(REMOTE_FEATURES).toEqual(['machineTargets', 'maxFiles', 'traitsFor', 'localOnly', 'pathPrepend', 'targetEnv', 'preferFiles', 'neverLocal', 'slot', 'wrap', 'leaseMaxMin', 'neverLocalMaxMin', 'maxInFlight'])
  })
})

describe('readResolved: what a dvitest() resolved', () => {
  it('the route, the targets (project and machine), the file, and which hooks are set', () => {
    const f = machineFile(TWO)
    vi.stubEnv('DVITEST_TARGETS_FILE', f)
    const p = dvitest({ machineTargets: true, route: 'auto', install: 'npm ci', traitsFor: () => [], targets: [{ name: 't1', transport: 'ssh', host: 'example-host-3', maxFiles: 3 }] })
    expect(readResolved(p)).toEqual({
      route: 'auto',
      machineFile: f,
      targets: [
        { name: 't1', maxFiles: 3, paused: false, from: 'project' },
        { name: 'box', maxFiles: 10, paused: false, from: 'machine' },
        { name: 'other', maxFiles: null, paused: true, from: 'machine' },
      ],
      install: true,
      traitsFor: true,
      localOnly: false,
    })
  })
  it('CONTROL: a dvitest() with no options gives the defaults; another object gives null', () => {
    expect(readResolved(dvitest())).toEqual({ route: 'manual', machineFile: null, targets: [], install: false, traitsFor: false, localOnly: false })
    expect(readResolved({ name: 'dvitest' })).toBeNull()
    expect(readResolved(null)).toBeNull()
  })
})

describe('a config error is said as in 0.2.1', () => {
  for (const machineTargets of [false, true]) {
    it(`targets: [null] (machineTargets ${machineTargets}): "a target needs a name", not a TypeError`, () => {
      vi.stubEnv('DVITEST_TARGETS_FILE', join(tempDir(), 'none.json'))
      expect(() => dvitest({ machineTargets, targets: [null as never] })).toThrow(/^dvitest: a target needs a name/)
    })
  }
})
