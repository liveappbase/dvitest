// Removes a queue folder a cell made, one file at a time: every entry of its known sub-folders
// (`slots`, `waiting`, and any the cell names), then its own files, then each folder with rmdir.
// It never deletes recursively: an entry it does not expect (a folder inside a sub-folder) is
// left, and so is everything above it. The cells' folders live under the repo's ignored .tmp.
import { chmodSync, lstatSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

function emptyFolder(dir: string): void {
  let names: string[]
  try {
    // a cell may have left a folder read-only
    chmodSync(dir, 0o755)
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const name of names) {
    const p = join(dir, name)
    try {
      if (!lstatSync(p).isDirectory()) unlinkSync(p)
    } catch {
      /* left behind, under the ignored .tmp */
    }
  }
}

export function tidyQueueDir(dir: string, subs: string[] = []): void {
  for (const sub of ['slots', 'waiting', ...subs]) {
    emptyFolder(join(dir, sub))
    try {
      rmdirSync(join(dir, sub))
    } catch {
      /* absent, or not empty */
    }
  }
  emptyFolder(dir)
  try {
    rmdirSync(dir)
  } catch {
    /* not empty: left under the ignored .tmp */
  }
}
