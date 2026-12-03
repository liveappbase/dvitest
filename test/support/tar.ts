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
