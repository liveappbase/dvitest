// Pins THE RESULT TAR IS UNTRUSTED (result.ts): what a target sends back is read here, never by a tar
// program, and a result with an entry that could reach outside its folder is refused whole (not ok,
// a why that says so, nothing written):
// - a name with a `..` part, a name with a leading `/`, a hard or symbolic link entry, a device or
//   FIFO entry, an entry whose size is over the bound (256 MiB), more entries than the bound (4096),
//   and the same in the run's own tar (`run.tar`, the tar a wrapped target builds inside its wrap and
//   its script sends inside its own tar).
// - CONTROL: a plain result merges; a result whose report comes in `run.tar` merges too, and the
//   inner tar cannot replace the script's own `rc` or `top`.
// - a tar of whole entries with no end (its two zero blocks cut off), or with only ONE of them, and
//   the same in `run.tar` -> refused, nothing written. CONTROL: the whole tar merges.
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { readResult } from '../src/remote/result.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'
import { BLOB, NO_MODULES, RUN, rawTar, tarOf } from './support/tar.js'

afterAll(cleanupFixtures)

const VERSION = '5.1.2'
const goodBlob = () => JSON.stringify([['1', '2', '3', null, 1, '4'], VERSION, [], [], {}])
const plain = { [BLOB]: goodBlob(), rc: '0\n', top: '/target/top', modules: NO_MODULES }
const read = (tar: Buffer) => {
  const into = join(tempDir(), 'into')
  return { r: readResult(tar, into, VERSION, '/local/top', RUN), into }
}
const nothingWritten = (into: string) => !existsSync(into) || readdirSync(into).length === 0
const base = [
  { name: 'rc', body: '0\n' },
  { name: 'top', body: '/target/top\n' },
  { name: 'modules', body: NO_MODULES },
]

describe('a result entry that could reach outside its folder: the result is refused', () => {
  const outside = /an entry outside the result folder/
  const notPlain = /an entry that is not a plain file/
  const cases: [string, Parameters<typeof rawTar>[0][number], RegExp][] = [
    ['a `..` part', { name: 'blob/../../x', body: 'x' }, outside],
    ['a leading /', { name: '/tmp/dvitest-x', body: 'x' }, outside],
    ['a symbolic link', { name: BLOB, type: '2', link: '/etc/passwd' }, notPlain],
    ['a hard link', { name: BLOB, type: '1', link: 'rc' }, notPlain],
    ['a device', { name: 'blob/dev', type: '3' }, notPlain],
    ['a FIFO', { name: 'blob/fifo', type: '6' }, notPlain],
    ['an entry over the size bound', { name: 'blob/big', size: 300 * 1024 * 1024 }, /an entry over 256 MiB/],
  ]
  for (const [what, entry, why] of cases) {
    it(what, () => {
      const { r, into } = read(rawTar([...base, { name: BLOB, body: goodBlob() }, entry]))
      expect(r.ok).toBe(false)
      expect(r.ok === false && r.why).toMatch(/^the result is refused: /)
      expect(r.ok === false && r.why).toMatch(why)
      expect(nothingWritten(into)).toBe(true)
    })
    it(`${what}, in the run's own tar`, () => {
      const inner = rawTar([{ name: BLOB, body: goodBlob() }, { name: 'modules', body: NO_MODULES }, entry])
      const { r, into } = read(rawTar([{ name: 'rc', body: '0\n' }, { name: 'top', body: '/target/top\n' }, { name: 'run.tar', body: inner }]))
      expect(r.ok === false && r.why).toMatch(/^the result is refused: in the run's own tar, /)
      expect(r.ok === false && r.why).toMatch(why)
      expect(nothingWritten(into)).toBe(true)
    })
  }
  it('more entries than the bound', () => {
    const many = Array.from({ length: 5000 }, (_, i) => ({ name: `blob/other-${i}.json`, body: '' }))
    const { r } = read(rawTar([...base, { name: BLOB, body: goodBlob() }, ...many]))
    expect(r.ok === false && r.why).toMatch(/^the result is refused: more than 4096 entries/)
  })
})

describe('CONTROL: a plain result merges', () => {
  it('as a target with no wrap sends it', () => {
    const { r } = read(tarOf(plain))
    expect(r).toMatchObject({ ok: true, rc: 0, top: '/target/top' })
  })
  it("its report in the run's own tar, inside the script's tar", () => {
    const inner = tarOf({ [BLOB]: goodBlob(), modules: NO_MODULES, rc: '7\n', top: '/elsewhere' })
    const { r } = read(rawTar([{ name: 'rc', body: '0\n' }, { name: 'top', body: '/target/top\n' }, { name: 'run.tar', body: inner }]))
    expect(r).toMatchObject({ ok: true, rc: 0, top: '/target/top' })
  })
})

describe('round 3, P2-4: a result tar that ends with no end-of-archive is refused', () => {
  it('whole entries, then nothing (the two zero blocks cut off): refused, nothing written', () => {
    const full = rawTar([...base, { name: BLOB, body: goodBlob() }])
    const { r, into } = read(full.subarray(0, full.length - 1024))
    expect(r).toEqual({ ok: false, why: 'the result is refused: the archive has no end' })
    expect(nothingWritten(into)).toBe(true)
  })
  it("the same in the run's own tar: refused", () => {
    const inner = rawTar([{ name: BLOB, body: goodBlob() }, { name: 'modules', body: NO_MODULES }])
    const { r } = read(rawTar([...base.slice(0, 2), { name: 'run.tar', body: inner.subarray(0, inner.length - 1024) }]))
    expect(r).toEqual({ ok: false, why: "the result is refused: in the run's own tar, the archive has no end" })
  })
  it('CONTROL: the same entries with their end: merged', () => {
    expect(read(rawTar([...base, { name: BLOB, body: goodBlob() }])).r).toMatchObject({ ok: true, rc: 0 })
  })
  it('round 5, P2-4: whole entries, then ONE zero block (the second cut off): refused, nothing written', () => {
    const full = rawTar([...base, { name: BLOB, body: goodBlob() }])
    const { r, into } = read(full.subarray(0, full.length - 512))
    expect(r).toEqual({ ok: false, why: 'the result is refused: the archive has no end' })
    expect(nothingWritten(into)).toBe(true)
  })
  it("round 5, P2-4: the same in the run's own tar: refused, nothing written", () => {
    const inner = rawTar([{ name: BLOB, body: goodBlob() }, { name: 'modules', body: NO_MODULES }])
    const { r, into } = read(rawTar([...base.slice(0, 2), { name: 'run.tar', body: inner.subarray(0, inner.length - 512) }]))
    expect(r).toEqual({ ok: false, why: "the result is refused: in the run's own tar, the archive has no end" })
    expect(nothingWritten(into)).toBe(true)
  })
})
