// Pins how a run's test files are NAMED for its journal row (FF-N, unit): a module id under the
// vitest root is named by its path from the root (`/` separators), the root and the id's folders
// taken by real path, so a root reached through a link names the same file; a test file that is a
// link inside the project is named by its link path. A name is written only when it is canonical
// project-relative: `..foo/x.test.ts` is named, `../x`, a path outside the root, a non-absolute or
// virtual id are not, and the bound is 1024 UTF-8 bytes (1024 named, 1025 not, multibyte). No
// usable root (none, or not absolute) names nothing.
//
// And, in real vitest runs of the queue fixture (FF-V), what a hold row gets: the states are
// VITEST'S, pinned here as vitest 5.1 gives them:
// - 3 files, 2 failing: `failed`, `failed`, `passed`; CONTROL all green: all `passed`, no errorFiles.
// - a wholly skipped file: `skipped`, never `passed`.
// - a test that SIGKILLs its worker (forks) in its body: `pending`, or `queued` under load (vitest
//   does not wait for the worker's collection report); at import: `queued`; the crash error names no
//   file (errorFilesMore). Each is `failed`.
// - `--bail=1`, one worker, the failing file first: it is `failed`, the files never started are
//   `queued`, and the row is `interrupted`.
// - an unhandled rejection in a file whose assertions pass: `failed`, that file `passed` and in
//   errorFiles; CONTROL dangerouslyIgnoreUnhandledErrors: `passed`, errorFiles still recorded.
// - COMPLETE OR ABSENT: a globalSetup that throws (no module at the end): no `files`, the error
//   counted; a worker that never starts (a bad node flag): no `files`, each error counted.
// - PLACEHOLDER MODULES (FF-V-P): `experimental.preParse` with a globalSetup that throws (vitest
//   still ends the run with the parsed modules, `pending`): no `files`, the error counted; the same
//   setup without preParse: the same row (no module; FF-V-P2's off arm is the control). preParse with a working setup: still no
//   `files` (the rule is by config); CONTROL off: files. Browser mode is pinned by a unit cell only
//   (plugin-unit FF-K1): no browser provider is installed here.
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { fileName } from '../src/run-files.js'
import { cleanupFixtures, freshQueueFixture, runFixture, tempDir, type QueueSpec } from './support/fixture.js'
import { killChildren } from './support/queue.js'

afterAll(cleanupFixtures)
afterEach(killChildren)

/** A project folder with tests/a.test.mjs in it. */
function project(): string {
  const root = tempDir()
  mkdirSync(join(root, 'tests'))
  writeFileSync(join(root, 'tests', 'a.test.mjs'), '')
  return root
}

describe('FF-N: a test file is named by its path from the vitest root', () => {
  it('an id under the root: its name, with / separators', () => {
    const root = project()
    expect(fileName(root, join(root, 'tests', 'a.test.mjs'))).toBe('tests/a.test.mjs')
  })

  it('a folder whose name starts with two dots (`..foo/x.test.ts`) is named', () => {
    const root = project()
    expect(fileName(root, join(root, '..foo', 'x.test.ts'))).toBe('..foo/x.test.ts')
  })

  for (const [what, id] of [
    ['`../x` (the folder above the root)', (root: string) => join(root, '..', 'x.test.ts')],
    ['an absolute path outside the root', () => join(tempDir(), 'x.test.ts')],
    ['a non-absolute id', () => 'tests/a.test.mjs'],
    ['a virtual id', () => '\0virtual:x.test.ts'],
    ['an id that is not a string', () => 42 as unknown as string],
  ] as const) {
    it(`${what}: not named`, () => {
      const root = project()
      expect(fileName(root, id(root))).toBeNull()
    })
  }

  it('1024 bytes (multibyte) is named; 1025 bytes is not', () => {
    const root = project()
    // 511 two-byte characters (1022 bytes) and two or three one-byte ones
    const at = 'é'.repeat(511)
    expect(Buffer.byteLength(`${at}ab`, 'utf8')).toBe(1024)
    expect(fileName(root, join(root, `${at}ab`))).toBe(`${at}ab`)
    expect(fileName(root, join(root, `${at}abc`))).toBeNull()
  })

  it('a root reached through a link still names tests/a.test.mjs', () => {
    const root = project()
    const link = join(tempDir(), 'link')
    symlinkSync(root, link)
    expect(fileName(link, join(root, 'tests', 'a.test.mjs'))).toBe('tests/a.test.mjs')
    // and the id spelled through the link too
    expect(fileName(root, join(link, 'tests', 'a.test.mjs'))).toBe('tests/a.test.mjs')
  })

  it('a test file that is a link inside the project is named by its link path, not where it points', () => {
    const root = project()
    mkdirSync(join(root, 'shared'))
    writeFileSync(join(root, 'shared', 'x.test.mjs'), '')
    symlinkSync(join(root, 'shared', 'x.test.mjs'), join(root, 'tests', 'x.test.mjs'))
    expect(fileName(root, join(root, 'tests', 'x.test.mjs'))).toBe('tests/x.test.mjs')
  })

  for (const [what, root] of [
    ['no root', undefined],
    ['an empty root', ''],
    ['a relative root', 'proj'],
    ['a root that is not a string', 7],
  ] as const) {
    it(`${what}: nothing is named`, () => {
      const real = project()
      expect(fileName(root, join(real, 'tests', 'a.test.mjs'))).toBeNull()
    })
  }
})

const FAIL = "import { expect, it } from 'vitest'\nit('fails', () => { expect(1).toBe(2) })\n"
const PASS = "import { expect, it } from 'vitest'\nit('passes', () => { expect(1).toBe(1) })\n"

/** The queue fixture with these test files in two/ (by name), run alone; its one hold row. */
async function holdOf(files: Record<string, string>, o: { test?: QueueSpec['test']; args?: string[]; extra?: Record<string, string> } = {}) {
  const dir = freshQueueFixture({ opts: { queue: { budget: 1, pollMs: 50 } }, ...(o.test === undefined ? {} : { test: o.test }) })
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, 'two', name), body)
  for (const [name, body] of Object.entries(o.extra ?? {})) writeFileSync(join(dir, name), body)
  const r = await runFixture(dir, { args: [...(o.args ?? []), ...Object.keys(files).map((f) => `two/${f}`)] })
  expect(r.holds, r.output).toHaveLength(1)
  return { r, dvitest: r.holds[0].dvitest as Record<string, unknown> }
}

describe('FF-V: a real run, the hold row records what vitest observed per file', () => {
  it('3 files, 2 failing: failed, failed, passed; no errorFiles', async () => {
    const { r, dvitest } = await holdOf({ 'a.test.mjs': FAIL, 'b.test.mjs': FAIL, 'c.test.mjs': PASS })
    expect(r.code).toBe(1)
    expect(dvitest).toEqual({ result: 'failed', files: { 'two/a.test.mjs': 'failed', 'two/b.test.mjs': 'failed', 'two/c.test.mjs': 'passed' } })
  })

  it('CONTROL: all green: all passed, no errorFiles', async () => {
    const { r, dvitest } = await holdOf({ 'a.test.mjs': PASS, 'b.test.mjs': PASS, 'c.test.mjs': PASS })
    expect(r.code).toBe(0)
    expect(dvitest).toEqual({ result: 'passed', files: { 'two/a.test.mjs': 'passed', 'two/b.test.mjs': 'passed', 'two/c.test.mjs': 'passed' } })
  })

  it('a wholly skipped file: skipped, never passed', async () => {
    const { dvitest } = await holdOf({ 'a.test.mjs': "import { describe, it } from 'vitest'\ndescribe.skip('all', () => { it('x', () => {}) })\n", 'c.test.mjs': PASS })
    expect(dvitest).toEqual({ result: 'passed', files: { 'two/a.test.mjs': 'skipped', 'two/c.test.mjs': 'passed' } })
  })

  it('a test that kills its own worker in its body: pending (queued when vitest had not recorded the collection yet); the crash error names no file', async () => {
    const { r, dvitest } = await holdOf({ 'k.test.mjs': "import { it } from 'vitest'\nit('kills', () => { process.kill(process.pid, 'SIGKILL') })\n", 'c.test.mjs': PASS }, { test: { pool: 'forks' } })
    expect(r.code).toBe(1)
    // vitest does not wait for the worker's collection report, so under load the file can still be queued
    const { files, ...rest } = dvitest as { files?: Record<string, string> }
    expect(rest).toEqual({ result: 'failed', errorFilesMore: 1 })
    expect(Object.keys(files ?? {}).sort()).toEqual(['two/c.test.mjs', 'two/k.test.mjs'])
    expect(['pending', 'queued']).toContain(files?.['two/k.test.mjs'])
    expect(files?.['two/c.test.mjs']).toBe('passed')
  })

  it('a test file that kills its own worker while it is imported: queued; the crash error names no file', async () => {
    const { r, dvitest } = await holdOf({ 'k.test.mjs': "import { it } from 'vitest'\nprocess.kill(process.pid, 'SIGKILL')\nit('never', () => {})\n", 'c.test.mjs': PASS }, { test: { pool: 'forks' } })
    expect(r.code).toBe(1)
    expect(dvitest).toEqual({ result: 'failed', files: { 'two/k.test.mjs': 'queued', 'two/c.test.mjs': 'passed' }, errorFilesMore: 1 })
  })

  it('--bail=1 on one worker, the failing file first: it is failed, the files never started are queued, the row interrupted', async () => {
    // the default sequencer runs the larger file first when nothing is cached
    const big = `${FAIL}${'// a larger file runs first\n'.repeat(200)}`
    const { r, dvitest } = await holdOf({ 'a.test.mjs': big, 'b.test.mjs': PASS, 'c.test.mjs': PASS }, { test: { fileParallelism: false }, args: ['--bail=1'] })
    expect(r.code).toBe(1)
    expect(dvitest).toEqual({ result: 'interrupted', files: { 'two/a.test.mjs': 'failed', 'two/b.test.mjs': 'queued', 'two/c.test.mjs': 'queued' } })
  })

  const UNHANDLED = "import { expect, it } from 'vitest'\nit('leaves an unhandled rejection', async () => {\n  Promise.reject(new Error('unhandled from the cell'))\n  await new Promise((r) => setTimeout(r, 20))\n  expect(1).toBe(1)\n})\n"

  it('an unhandled rejection in b, whose assertions pass: failed, b passed and in errorFiles', async () => {
    const { r, dvitest } = await holdOf({ 'b.test.mjs': UNHANDLED, 'c.test.mjs': PASS })
    expect(r.code).toBe(1)
    expect(dvitest).toEqual({ result: 'failed', files: { 'two/b.test.mjs': 'passed', 'two/c.test.mjs': 'passed' }, errorFiles: ['two/b.test.mjs'] })
  })

  it('CONTROL: the same with dangerouslyIgnoreUnhandledErrors: passed, errorFiles still recorded', async () => {
    const { r, dvitest } = await holdOf({ 'b.test.mjs': UNHANDLED, 'c.test.mjs': PASS }, { test: { dangerouslyIgnoreUnhandledErrors: true } })
    expect(r.code).toBe(0)
    expect(dvitest).toEqual({ result: 'passed', files: { 'two/b.test.mjs': 'passed', 'two/c.test.mjs': 'passed' }, errorFiles: ['two/b.test.mjs'] })
  })

  it('a globalSetup that throws (the run ends with no module): no files, the error counted', async () => {
    const { r, dvitest } = await holdOf({ 'c.test.mjs': PASS }, { test: { globalSetup: ['./gs-throw.mjs'] }, extra: { 'gs-throw.mjs': "export default function () { throw new Error('the globalSetup threw') }\n" } })
    expect(r.code).toBe(1)
    expect(dvitest).toEqual({ result: 'failed', errorFilesMore: 1 })
  })

  // FF-V-P: under `experimental.preParse` vitest registers the modules it parsed before the
  // globalSetup, so a run whose globalSetup throws still ends with them (`pending`, no worker ran):
  // the row records no `files` for any run under that config, and its errors as usual
  const GS_THROW = { 'gs-throw.mjs': "export default function () { throw new Error('the globalSetup threw') }\n" }

  it('FF-V-P1: experimental.preParse with a globalSetup that throws: no files, the unnamed error counted; the same setup without preParse gives the same row (vitest ends it with no module at all; FF-V-P2 is the control that gives files)', async () => {
    const on = await holdOf({ 'c.test.mjs': PASS }, { test: { globalSetup: ['./gs-throw.mjs'], experimental: { preParse: true } }, extra: GS_THROW })
    expect(on.r.code).toBe(1)
    expect(on.dvitest).toEqual({ result: 'failed', errorFilesMore: 1 })
    const off = await holdOf({ 'c.test.mjs': PASS }, { test: { globalSetup: ['./gs-throw.mjs'] }, extra: GS_THROW })
    expect(off.r.code).toBe(1)
    expect(off.dvitest).toEqual({ result: 'failed', errorFilesMore: 1 })
  })

  it('FF-V-P2: experimental.preParse with a working globalSetup: still no files (the rule is by config); CONTROL preParse off: files', async () => {
    const on = await holdOf({ 'a.test.mjs': FAIL, 'c.test.mjs': PASS }, { test: { experimental: { preParse: true } } })
    expect(on.r.code).toBe(1)
    expect(on.dvitest).toEqual({ result: 'failed' })
    const off = await holdOf({ 'a.test.mjs': FAIL, 'c.test.mjs': PASS })
    expect(off.dvitest).toEqual({ result: 'failed', files: { 'two/a.test.mjs': 'failed', 'two/c.test.mjs': 'passed' } })
  })

  it('a worker that never starts (a node flag that does not exist): no files, each error counted', async () => {
    const { r, dvitest } = await holdOf({ 'a.test.mjs': PASS, 'c.test.mjs': PASS }, { test: { pool: 'forks', execArgv: ['--no-such-node-flag'] } })
    expect(r.code).toBe(1)
    expect(dvitest).toEqual({ result: 'failed', errorFilesMore: 2 })
  })
})
