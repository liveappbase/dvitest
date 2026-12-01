// Pins that a remote run gives vitest's SIGINT and SIGTERM handlers BACK on every path. While a run
// is away, the plugin sets them aside (vitest's own would exit at once and leave the run going on
// the target) and listens itself; whatever happens next, the process must end up with exactly the
// handlers it had: a whole result, a red result, a transport that throws before the run started
// (the run then stays here) and after it (RED, with the target named and one journal row), and
// Ctrl-C (one cell each). The start is called in this process with a fake vitest and a fake transport object; the
// handlers present before it are sentinels this file adds.
//
// This relies on vitest's own handlers being plain process listeners, which the plugin can set
// aside and put back: the latest-vitest-5 leg runs this file (ci.yml).
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { QueueRun } from '../src/plugin.js'
import { routeStart } from '../src/remote/start.js'
import type { Transport, TransportRun } from '../src/remote/types.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'
import { freshRemote } from './support/remote.js'
import { tarOf } from './support/tar.js'

afterAll(cleanupFixtures)

const VERSION = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'node_modules', 'vitest', 'package.json'), 'utf8')).version as string
// a blob as vitest writes it (flatted), listing the one test file the fake vitest resolved
const goodBlob = () => JSON.stringify([['1', '3', '4', null, 1, '5'], VERSION, '/target/top/tests/b.test.mjs', ['6'], [], {}, { filepath: '2', projectName: '7' }, ''])

type Part = 'whole' | 'red' | 'throw' | 'throw-after' | 'ctrl-c'

function transport(part: Part): Transport {
  return {
    name: 'fake',
    async probe() {},
    async run(r: TransportRun) {
      if (part === 'throw') throw new Error('the transport throws')
      r.onStderr(Buffer.from(`dvitest: started ${r.run}\n`))
      if (part === 'throw-after') throw new Error('the transport throws after the start')
      if (part === 'ctrl-c') {
        // the run waits until it is stopped; the test sends SIGINT to this process
        setTimeout(() => process.emit('SIGINT'), 50)
        await new Promise((resolve) => r.signal.addEventListener('abort', resolve, { once: true }))
        return { code: 130, stdout: Buffer.alloc(0) }
      }
      const blob = part === 'red' ? '{"cut' : goodBlob()
      return { code: 0, stdout: tarOf({ [`blob/${r.run}.json`]: blob, rc: '0\n', top: '/target/top', modules: JSON.stringify({ run: r.run, modules: [], own: [] }) }) }
    },
  }
}

function fakeVitest(root: string) {
  return {
    version: VERSION,
    config: { watch: false, reporters: [] as unknown[], root } as Record<string, any> & { watch: boolean; reporters: unknown[]; root: string },
    projects: [],
    globTestSpecifications: async () => [{ moduleId: join(root, 'tests', 'b.test.mjs'), project: { name: '' } }] as never[],
    clearSpecificationsCache: () => {},
    onClose: () => {},
  }
}

const sentinels = { SIGINT: () => {}, SIGTERM: () => {} }
let saved: { cwd: string; argv: string[]; env: NodeJS.ProcessEnv }

beforeEach(() => {
  saved = { cwd: process.cwd(), argv: process.argv, env: { ...process.env } }
  process.on('SIGINT', sentinels.SIGINT)
  process.on('SIGTERM', sentinels.SIGTERM)
})

afterEach(() => {
  process.off('SIGINT', sentinels.SIGINT)
  process.off('SIGTERM', sentinels.SIGTERM)
  process.chdir(saved.cwd)
  process.argv = saved.argv
  for (const k of Object.keys(process.env)) if (!(k in saved.env)) delete process.env[k]
  Object.assign(process.env, saved.env)
  vi.restoreAllMocks()
})

async function start(part: Part): Promise<{ before: { SIGINT: Function[]; SIGTERM: Function[] }; after: { SIGINT: Function[]; SIGTERM: Function[] }; exit: unknown[]; error: unknown; rows: any[] }> {
  const dir = freshRemote()
  const queue = join(tempDir(), 'queue')
  process.chdir(dir)
  process.argv = [process.execPath, join(dir, 'node_modules', 'vitest', 'vitest.mjs'), 'run']
  for (const k of ['DVITEST_ROLE', 'DVITEST_CHILD', 'DVITEST_QUEUE_HELD', 'DVITEST_LOCAL']) delete process.env[k]
  Object.assign(process.env, { DVITEST_TARGET: 'box', DVITEST_CACHE_DIR: join(tempDir(), 'cache'), DVITEST_QUEUE_DIR: queue })
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
  const vitest = fakeVitest(dir)
  const opts = { targets: [{ name: 'box', transport: transport(part) }] }
  const run = new QueueRun(vitest as never, opts)
  const before = { SIGINT: process.rawListeners('SIGINT'), SIGTERM: process.rawListeners('SIGTERM') }
  let error: unknown = null
  try {
    await routeStart(vitest as never, opts, run)
  } catch (e) {
    error = e
  }
  const after = { SIGINT: process.rawListeners('SIGINT'), SIGTERM: process.rawListeners('SIGTERM') }
  const journal = join(queue, 'admits.jsonl')
  const rows = existsSync(journal) ? readFileSync(journal, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
  return { before, after, exit: exit.mock.calls.map((c) => c[0]), error, rows }
}

describe("A-4: vitest's signal handlers are given back on every path", () => {
  it('a whole result', async () => {
    const r = await start('whole')
    expect(r.error).toBeNull()
    expect(r.before.SIGINT).toContain(sentinels.SIGINT)
    expect(r.after).toEqual(r.before)
  })

  it('a red result', async () => {
    const r = await start('red')
    expect(String(r.error)).toMatch(/the run is RED/)
    expect(r.after).toEqual(r.before)
  })

  it('a transport that throws before the run started: the run stays here', async () => {
    const r = await start('throw')
    expect(r.error).toBeNull()
    expect(r.after).toEqual(r.before)
  })

  it('a transport that throws after the run started: RED, the target named, one journal row', async () => {
    const r = await start('throw-after')
    expect(String(r.error)).toMatch(/target "box": .*the transport throws after the start.* the run is RED/)
    expect(r.rows.filter((x) => x.remote === 'box')).toEqual([expect.objectContaining({ remoteFailed: expect.stringMatching(/throws after the start/) })])
    expect(r.after).toEqual(r.before)
  })

  it('Ctrl-C', async () => {
    const r = await start('ctrl-c')
    expect(r.exit).toEqual([130])
    expect(r.after).toEqual(r.before)
  })
})
