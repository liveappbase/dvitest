// Pins neverLocal where the route has no target, at the plugin (dvitest().configureVitest, with a
// fake vitest and no transport):
// - NO TARGETS: a project that sets neverLocal and has no target (none configured, a broken machine
//   file that leaves none, or route 'local') FAILS a run for which neverLocal gives a reason, with
//   one line `dvitest: this run never runs here (<reason>), and no target takes it (no targets[:
//   why])` (the broken file's own line named), holding no slot, and one refused row. CONTROL:
//   neverLocal returning nothing -> the start goes on (it runs here). CONTROL: watch mode runs here
//   and neverLocal is not asked.
// - DVITEST_LOCAL=1 is a person's escape: the run runs here, and one line says it runs here despite
//   neverLocal (<reason>) because DVITEST_LOCAL=1. CONTROL: neverLocal returning nothing -> no line.
//   A throw in neverLocal under DVITEST_LOCAL=1: the run runs here, and one line names the failure
//   (the throw without the escape fails the start: prefer-never.test.ts, route-slot.test.ts).
// - PROJECT-BASED RUNS (real vitest): neverLocal in the ROOT config, with no targets and project
//   configs that do not extend it, fails the start with the never-runs-here line, and no test runs;
//   neverLocal in a LATER project's dvitest(), after a first project's dvitest() without it, fails
//   it the same way. CONTROL: the same shapes with neverLocal returning nothing run, with no line.
//   vitest runs the projects' hooks together: a first project with targets that SENDS the run, and
//   a later project whose neverLocal gives a reason -> the start does not fail, the result is
//   merged, no line. CONTROL: the first project's route keeps the run here (its target paused) ->
//   the start fails with the line.
// - A project-based failure goes through the run's own `nowhere`: one refused row, and the local
//   slot the first project's route kept is given back.
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dvitest, type DvitestOptions, type DvitestPlugin } from '../src/index.js'
import type { Target } from '../src/remote/types.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'
import { probe, slotFile } from './support/queue.js'
import { freshRemote, git, runRemote } from './support/remote.js'

afterAll(cleanupFixtures)

const REASON = 'the whole suite'
const BOX: Target = { name: 'box', transport: 'ssh', host: 'example-host' }

let saved: { argv: string[]; env: NodeJS.ProcessEnv }
beforeEach(() => {
  saved = { argv: process.argv, env: { ...process.env } }
  for (const k of ['DVITEST_ROLE', 'DVITEST_CHILD', 'DVITEST_QUEUE_HELD', 'DVITEST_LOCAL', 'DVITEST_TARGET', 'DVITEST_QUEUE_DIR', 'DVITEST_QUEUE_SLOTS', 'DVITEST_TARGETS_FILE']) delete process.env[k]
  process.env.DVITEST_CACHE_DIR = join(tempDir(), 'cache')
  process.argv = [process.execPath, join(tempDir(), 'node_modules', 'vitest', 'vitest.mjs'), 'run']
})
afterEach(() => {
  process.argv = saved.argv
  for (const k of Object.keys(process.env)) if (!(k in saved.env)) delete process.env[k]
  Object.assign(process.env, saved.env)
  vi.restoreAllMocks()
})

/** A vitest as the plugin sees it, with three test files. */
function fakeVitest(o: { watch?: boolean } = {}) {
  const root = tempDir()
  const project = { name: '', config: {} }
  const specs = ['a', 'b', 'c'].map((n) => ({ moduleId: join(root, 'tests', `${n}.test.mjs`), project }))
  const closers: (() => void)[] = []
  return {
    version: '5.1.2',
    config: { watch: o.watch === true, reporters: [] as unknown[], root } as Record<string, any> & { watch: boolean; reporters: unknown[]; root: string },
    projects: [],
    globTestSpecifications: async () => [...specs] as never[],
    clearSpecificationsCache: () => {},
    onClose: (fn: () => void) => closers.push(fn),
    close: () => closers.splice(0).forEach((f) => f()),
  }
}

function setup(o: Partial<DvitestOptions>, v = fakeVitest()) {
  const queue = join(tempDir(), 'queue')
  const plugin = dvitest({ queue: { dir: queue, budget: 1 }, ...o }) as DvitestPlugin
  const lines: string[] = []
  const write = process.stderr.write.bind(process.stderr)
  vi.spyOn(process.stderr, 'write').mockImplementation(((c: string | Uint8Array, ...rest: never[]) => (lines.push(String(c)), write(c, ...rest))) as never)
  const rows = () => {
    const f = join(queue, 'admits.jsonl')
    return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
  }
  const held = () => ['slot-0', 'fast-0'].filter((n) => probe(slotFile(queue, n)) === 'held')
  return { start: () => plugin.configureVitest({ vitest: v }) as unknown as Promise<void>, v, lines, rows, held }
}

const failure = async (p: Promise<void>) => {
  const e = await p.then(() => null, (x: unknown) => x)
  if (!(e instanceof Error)) throw new Error('the start did not fail')
  return e.message
}
const line = (why: string) => `dvitest: this run never runs here (${REASON}), and no target takes it (${why})`

describe('neverLocal with no target', () => {
  it('no targets configured + a reason: the start fails with the line, no slot, one refused row', async () => {
    const s = setup({ neverLocal: () => REASON })
    expect(await failure(s.start())).toBe(line('no targets'))
    expect(s.held()).toEqual([])
    expect(s.rows()).toEqual([expect.objectContaining({ refused: true, refusal: line('no targets'), routedBy: `neverLocal: ${REASON}` })])
    s.v.close()
  })

  it('a broken machine file that leaves no target + a reason: the start fails, naming the file\'s line', async () => {
    const file = join(tempDir(), 'targets.json')
    writeFileSync(file, '{ "targets": [', { mode: 0o600 })
    process.env.DVITEST_TARGETS_FILE = file
    const s = setup({ machineTargets: true, neverLocal: () => REASON })
    expect(await failure(s.start())).toBe(line(`no targets: the machine file ${file} is not used (it is not JSON)`))
    expect(s.held()).toEqual([])
    s.v.close()
  })

  it("route 'local' + a reason: the start fails", async () => {
    const s = setup({ route: 'local', targets: [BOX], neverLocal: () => REASON })
    expect(await failure(s.start())).toBe(line("no targets: the route is 'local'"))
    expect(s.held()).toEqual([])
    s.v.close()
  })

  it('CONTROL: no targets + neverLocal returning nothing: the start goes on (the run runs here)', async () => {
    let asked = 0
    const s = setup({ neverLocal: () => ((asked += 1), undefined) })
    await s.start()
    expect(asked, 'it was asked').toBe(1)
    expect(s.lines.filter((l) => l.includes('never runs here'))).toEqual([])
    s.v.close()
  })

  it('CONTROL: watch mode runs here, and neverLocal is not asked', async () => {
    process.argv = [process.argv[0]!, process.argv[1]!]
    const s = setup({ neverLocal: () => {
      throw new Error('neverLocal was asked')
    } }, fakeVitest({ watch: true }))
    await s.start()
    expect(s.rows().filter((r) => r.refused === true)).toEqual([])
    s.v.close()
  })
})

describe('DVITEST_LOCAL=1 is the escape', () => {
  const despite = `dvitest: this run runs here despite neverLocal (${REASON}), because DVITEST_LOCAL=1\n`
  const cases: [string, Partial<DvitestOptions>][] = [
    ['with a target', { targets: [BOX], route: 'auto' }],
    ['with no target', {}],
  ]
  for (const [what, o] of cases) {
    it(`${what}: the run runs here, and one line says so`, async () => {
      process.env.DVITEST_LOCAL = '1'
      const s = setup({ ...o, neverLocal: () => REASON })
      await s.start()
      expect(s.lines.filter((l) => l === despite)).toHaveLength(1)
      expect(s.rows().filter((r) => r.refused === true)).toEqual([])
      s.v.close()
    })
  }
  it('a throw in neverLocal: the run runs here, and one line names the failure', async () => {
    process.env.DVITEST_LOCAL = '1'
    const s = setup({ targets: [BOX], route: 'auto', neverLocal: () => {
      throw new Error('boom')
    } })
    await s.start()
    expect(s.lines.filter((l) => l === 'dvitest: this run runs here because DVITEST_LOCAL=1, and neverLocal failed (boom)\n')).toHaveLength(1)
    s.v.close()
  })
  it('CONTROL: neverLocal returning nothing -> no line', async () => {
    process.env.DVITEST_LOCAL = '1'
    const s = setup({ targets: [BOX], route: 'auto', neverLocal: () => null })
    await s.start()
    expect(s.lines.filter((l) => l.includes('despite neverLocal'))).toEqual([])
    s.v.close()
  })
})

describe('project-based runs (real vitest)', () => {
  const put = (path: string, body: string) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, body)
  }
  const NEVER_LINE = /dvitest: this run never runs here \(the whole suite\), and no target takes it \(/
  /** A monorepo of two projects whose configs do not extend the root. `root`, `a`, `b`: the
   *  dvitest() options each config carries (null: no dvitest()), as source text. */
  const monorepo = (o: { root: string | null; a: string | null; b: string | null }) => {
    const dir = freshRemote()
    const imp = "import { witnessPlugin } from 'dvt-harness/witness.mjs'\n"
    put(join(dir, 'vitest.config.mjs'), `import { defineConfig } from 'vitest/config'\n${imp}export default defineConfig({ plugins: [${o.root === null ? '' : `witnessPlugin(${o.root})`}], test: { projects: ['packages/*'] } })\n`)
    for (const p of ['a', 'b'] as const) {
      const opts = o[p]
      put(join(dir, 'packages', p, 'vitest.config.mjs'), `import { defineConfig } from 'vitest/config'\n${imp}export default defineConfig({ plugins: [${opts === null ? '' : `witnessPlugin(${opts})`}], test: { name: '${p}', include: ['*.test.mjs'] } })\n`)
      put(join(dir, 'packages', p, `${p}.test.mjs`), "import { it } from 'vitest'\nit('ok', () => {})\n")
    }
    git(dir, 'add', '-A')
    git(dir, 'commit', '-qm', 'projects')
    return dir
  }
  const reason = "{ neverLocal: () => 'the whole suite' }"
  const nothing = '{ neverLocal: () => undefined }'

  it('neverLocal in the root config, no targets, projects that do not extend it: the start fails, no test runs', async () => {
    const r = await runRemote(monorepo({ root: reason, a: '{}', b: null }), { env: { DVITEST_TARGET: undefined } })
    expect(r.output).toMatch(NEVER_LINE)
    expect(r.output).not.toMatch(/2 passed/)
    expect(r.code, r.output).not.toBe(0)
  })

  it("neverLocal in a later project's dvitest(), the first project's without it: the start fails", async () => {
    const r = await runRemote(monorepo({ root: null, a: '{}', b: reason }), { env: { DVITEST_TARGET: undefined } })
    expect(r.output).toMatch(NEVER_LINE)
    expect(r.output).not.toMatch(/2 passed/)
    expect(r.code, r.output).not.toBe(0)
  })

  it('CONTROL: the root shape with neverLocal returning nothing: the run runs, no line', async () => {
    const r = await runRemote(monorepo({ root: nothing, a: '{}', b: null }), { env: { DVITEST_TARGET: undefined } })
    expect(r.output).not.toMatch(/never runs here/)
    expect(r.code, r.output).toBe(0)
  })

  /** Project a sends the run to target t1 (or keeps it here, its target paused); project b's
   *  dvitest() has `bOpts`. */
  const sending = (bOpts: string, paused = false) => {
    const dir = freshRemote()
    const tgt = JSON.stringify({ gitDir: join(dir, 'target-git'), paused, env: { DVITEST_QUEUE_DIR: join(dir, 'target-queue'), DVITEST_CACHE_DIR: join(dir, 'target-cache') } })
    const imp = "import { witnessPlugin } from 'dvt-harness/witness.mjs'\nimport { localTransport } from 'dvt-harness/local-transport.mjs'\n"
    put(join(dir, 'vitest.config.mjs'), "import { defineConfig } from 'vitest/config'\nexport default defineConfig({ test: { projects: ['packages/*'] } })\n")
    put(join(dir, 'packages', 'a', 'vitest.config.mjs'), `import { defineConfig } from 'vitest/config'\n${imp}export default defineConfig({ plugins: [witnessPlugin({ targets: [{ name: 't1', transport: localTransport(), ...${tgt} }] })], test: { name: 'a', include: ['*.test.mjs'] } })\n`)
    put(join(dir, 'packages', 'b', 'vitest.config.mjs'), `import { defineConfig } from 'vitest/config'\n${imp}export default defineConfig({ plugins: [witnessPlugin(${bOpts})], test: { name: 'b', include: ['*.test.mjs'] } })\n`)
    for (const p of ['a', 'b']) put(join(dir, 'packages', p, `${p}.test.mjs`), "import { it } from 'vitest'\nit('ok', () => {})\n")
    git(dir, 'add', '-A')
    git(dir, 'commit', '-qm', 'projects')
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    return dir
  }

  it("a first project with targets sends the run, a later project's neverLocal gives a reason: the run is merged, no failure", async () => {
    const r = await runRemote(sending(reason))
    expect(r.calls, r.output).toEqual(['probe t1', 'run t1'])
    expect(r.output).not.toMatch(/never runs here/)
    expect(r.code, r.output).toBe(0)
  })

  it("CONTROL: the first project's route keeps the run here (its target paused): the start fails with the line", async () => {
    const r = await runRemote(sending(reason, true))
    expect(r.calls, r.output).toEqual([])
    expect(r.output).toMatch(NEVER_LINE)
    expect(r.code, r.output).not.toBe(0)
  })

  it('CONTROL: the later-project shape with neverLocal returning nothing: the run runs, no line', async () => {
    const r = await runRemote(monorepo({ root: null, a: '{}', b: nothing }), { env: { DVITEST_TARGET: undefined } })
    expect(r.output).not.toMatch(/never runs here/)
    expect(r.code, r.output).toBe(0)
  })
})

describe('a project-based failure goes through the run (in this process)', () => {
  it("a later project's neverLocal fails the start: one refused row, and the first project's kept local slot is given back", async () => {
    const queue = join(tempDir(), 'queue')
    const v = fakeVitest()
    const a = dvitest({ queue: { dir: queue, budget: 1 }, route: 'auto', targets: [BOX] }) as DvitestPlugin
    const b = dvitest({ queue: { dir: queue, budget: 1 }, neverLocal: () => REASON }) as DvitestPlugin
    const held = () => ['slot-0', 'fast-0'].filter((n) => probe(slotFile(queue, n)) === 'held')
    await (a.configureVitest({ vitest: v }) as unknown as Promise<void>)
    expect(held(), 'CONTROL: the first project kept the free local slot').not.toEqual([])
    const msg = await failure(b.configureVitest({ vitest: v }) as unknown as Promise<void>)
    expect(msg).toMatch(/^dvitest: this run never runs here \(the whole suite\), and no target takes it \(neverLocal is set in only some project configs/)
    expect(held(), 'no slot held').toEqual([])
    const f = join(queue, 'admits.jsonl')
    const rows = existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
    expect(rows).toEqual([expect.objectContaining({ refused: true, routedBy: `neverLocal: ${REASON}` })])
    v.close()
  })
})
