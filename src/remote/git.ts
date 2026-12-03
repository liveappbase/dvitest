// What a target needs to know about the tree here: its top, HEAD, its branch and the default
// branch, and a key that names the project on a target (for its pushed history).
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { USER_GIT, userEnv } from './store.js'

export interface GitInfo {
  top: string
  head: string
  branch: string | null
  base: { name: string; sha: string } | null
  /** The project's name on a target: the folder name and a hash of where it comes from. */
  key: string
}

function git(cwd: string, ...args: string[]): string | null {
  try {
    // as the user's git sees the repository, on the real history (store.ts)
    return execFileSync('git', ['-C', cwd, ...USER_GIT, ...args], { env: userEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return null
  }
}

const sanitize = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_').slice(0, 40) || '_'

/** Why git itself refuses the repository `cwd` is in, as one line, or null: a repository another
 *  user owns that the user's git does not trust (`safe.directory`). */
export function gitRefusal(cwd: string): string | null {
  try {
    execFileSync('git', ['-C', cwd, ...USER_GIT, 'rev-parse', '--show-toplevel'], { env: userEnv(), stdio: ['ignore', 'ignore', 'pipe'] })
    return null
  } catch (e) {
    const err = String((e as { stderr?: Buffer | string }).stderr ?? '')
    const line = err.split('\n').find((l) => /dubious ownership/.test(l))
    if (line === undefined) return null
    return `git refuses this repository: ${line.replace(/^fatal:\s*/, '').trim()} (another user owns it). Trust it with git config --global --add safe.directory <its path>, or run here.`
  }
}

/** The git facts of the tree `cwd` is in, or null when it is not a git work tree with a commit. */
export function gitInfo(cwd: string): GitInfo | null {
  const top = git(cwd, 'rev-parse', '--show-toplevel')
  if (top === null || top === '') return null
  const head = git(top, 'rev-parse', '--verify', '-q', 'HEAD^{commit}')
  if (head === null || head === '') return null
  const branch = git(top, 'symbolic-ref', '-q', '--short', 'HEAD') || null
  let base: GitInfo['base'] = null
  const originHead = git(top, 'symbolic-ref', '-q', 'refs/remotes/origin/HEAD')
  const candidates = [...(originHead ? [originHead.replace(/^refs\/remotes\/origin\//, '')] : []), 'main', 'master']
  for (const name of candidates) {
    const sha = git(top, 'rev-parse', '--verify', '-q', `refs/remotes/origin/${name}^{commit}`)
    if (sha) {
      base = { name, sha }
      break
    }
  }
  const origin = git(top, 'config', '--get', 'remote.origin.url') || top
  const key = `${sanitize(basename(top))}-${createHash('sha256').update(origin).digest('hex').slice(0, 12)}`
  return { top, head, branch, base, key }
}
