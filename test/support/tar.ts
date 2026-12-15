// A tar of a few files, as a target sends its result folder back: written to a temp folder, then
// packed by the system's tar (the same program a target uses).
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tempDir } from './fixture.js'

/** The run id of the unit cells' remote runs (their `input`), and the name its report has. */
export const RUN = 'r1'
export const BLOB = `blob/${RUN}.json`

/** The module list of run RUN, which loaded nothing from outside its tree (remote/modules.ts). */
export const NO_MODULES = `{"run":"${RUN}","modules":[],"own":[]}`

export function tarOf(files: Record<string, string>): Buffer {
  const dir = tempDir()
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), text)
  }
  return execFileSync('tar', ['-C', dir, '-cf', '-', '.'], { maxBuffer: 64 * 1024 * 1024 })
}

/** A ustar archive written here, entry by entry, for the shapes no tar program writes on request: a
 *  name with `..` or a leading `/`, a link or a device entry, a size field larger than the body. */
export function rawTar(entries: { name: string; type?: string; body?: string | Buffer; size?: number; link?: string }[]): Buffer {
  const blocks: Buffer[] = []
  for (const e of entries) {
    const body = Buffer.isBuffer(e.body) ? e.body : Buffer.from(e.body ?? '')
    const h = Buffer.alloc(512)
    h.write(e.name, 0, 100, 'utf8')
    h.write('0000644\0', 100, 'latin1')
    h.write('0000000\0', 108, 'latin1')
    h.write('0000000\0', 116, 'latin1')
    h.write(`${(e.size ?? body.length).toString(8).padStart(11, '0')}\0`, 124, 'latin1')
    h.write('00000000000\0', 136, 'latin1')
    h.write('        ', 148, 'latin1')
    h.write(e.type ?? '0', 156, 'latin1')
    if (e.link !== undefined) h.write(e.link, 157, 100, 'utf8')
    h.write('ustar\0', 257, 'latin1')
    h.write('00', 263, 'latin1')
    let sum = 0
    for (const b of h) sum += b
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1')
    blocks.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512))
  }
  blocks.push(Buffer.alloc(1024))
  return Buffer.concat(blocks)
}
