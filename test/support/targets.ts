// REAL TARGETS for the e2e cells, made per test file and removed at its end:
//   rtest          a container from test/fixtures/target (sshd + rtest's own server scripts), reached
//                  with the rtest client (DVITEST_E2E_RTEST names it, else `rtest` on the PATH)
//   ssh-container  the same kind of container, reached with the ssh transport
//   ssh-local      an sshd started for the cell on 127.0.0.1, as this user (the darwin target on a
//                  Mac): the ssh transport, with no container
// DVITEST_E2E lists the kinds to run (comma separated); a kind that is listed and cannot start
// FAILS its cells, it is never skipped. Keys are made per run and never leave the temp folder.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { REPO, tempDir } from './fixture.js'

export type Kind = 'rtest' | 'ssh-container' | 'ssh-local'

export const wanted = (): Kind[] =>
  (process.env.DVITEST_E2E ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s): s is Kind => s === 'rtest' || s === 'ssh-container' || s === 'ssh-local')

export interface E2ETarget {
  kind: Kind
  /** The target, as JSON for the fixture config (its name is `box`). */
  target: Record<string, unknown>
  /** A shell command where the target's files are (in the container, or here). */
  sh: (cmd: string) => string
  /** Where the target keeps files for a cell (a folder on the target). */
  scratch: string
  /** The target's queue folder. */
  queue: string
  /** Stop answering (the container is paused) and answer again. */
  pause?: () => void
  unpause?: () => void
  stop: () => void
}

const run = (cmd: string, args: string[], o: { input?: string; cwd?: string } = {}) =>
  execFileSync(cmd, args, { encoding: 'utf8', stdio: [o.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], input: o.input, cwd: o.cwd, maxBuffer: 64 * 1024 * 1024 })

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const a = s.address()
      s.close(() => (typeof a === 'object' && a !== null ? resolve(a.port) : reject(new Error('no port'))))
    })
  })
}

function keypair(dir: string): { key: string; pub: string } {
  const key = join(dir, 'id_e2e')
  run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'dvitest-e2e', '-f', key])
  return { key, pub: readFileSync(`${key}.pub`, 'utf8').trim() }
}

const sshOpts = (port: number, key: string) => ['ssh', '-p', String(port), '-i', key, '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'LogLevel=ERROR', '-o', 'IdentitiesOnly=yes']

async function waitSsh(ssh: string[], host: string, ms = 60_000): Promise<void> {
  const until = Date.now() + ms
  let last = ''
  while (Date.now() < until) {
    try {
      run(ssh[0]!, [...ssh.slice(1), '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=3', host, 'true'])
      return
    } catch (e) {
      last = String((e as { stderr?: string }).stderr ?? e)
      await new Promise((r) => setTimeout(r, 300))
    }
  }
  throw new Error(`the target did not answer ssh: ${last}`)
}

const IMAGE_DIR = join(REPO, 'test', 'fixtures', 'target')

/** Build the target image once per content and Node.js major; returns its tag. */
export function targetImage(): string {
  const major = process.versions.node.split('.')[0]!
  const h = createHash('sha256')
  for (const f of readdirSync(IMAGE_DIR).sort()) h.update(f).update(readFileSync(join(IMAGE_DIR, f)))
  const tag = `dvitest-e2e-target:${major}-${h.digest('hex').slice(0, 12)}`
  try {
    run('docker', ['image', 'inspect', tag])
  } catch {
    run('docker', ['build', '-q', '--build-arg', `NODE_VERSION=${major}`, '-t', tag, IMAGE_DIR])
  }
  return tag
}

/** A target container: started, answering ssh, removed by `stop` (by its own id, only). */
export async function containerTarget(kind: 'rtest' | 'ssh-container', name = 'box'): Promise<E2ETarget> {
  const dir = tempDir()
  const { key, pub } = keypair(dir)
  const image = targetImage()
  const id = run('docker', ['run', '-d', '--rm', '-p', '127.0.0.1::22', '-e', `TARGET_AUTHORIZED_KEY=${pub}`, image]).trim()
  try {
    const port = Number(run('docker', ['port', id, '22/tcp']).trim().split('\n')[0]!.split(':').pop())
    const ssh = sshOpts(port, key)
    const host = 'runner@127.0.0.1'
    await waitSsh(ssh, host)
    const sh = (cmd: string) => run('docker', ['exec', '-u', 'runner', id, 'bash', '-c', cmd])
    const scratch = `/tmp/e2e-${Math.random().toString(16).slice(2, 10)}`
    sh(`mkdir -p ${scratch}`)
    const rtest = process.env.DVITEST_E2E_RTEST ?? 'rtest'
    const target: Record<string, unknown> =
      kind === 'rtest'
        ? { name, transport: 'rtest', host, ssh, rtest, traits: ['linux'] }
        : { name, transport: 'ssh', host, ssh, traits: ['linux'] }
    return {
      kind,
      target,
      sh,
      scratch,
      queue: '/home/runner/.dvitest/queue',
      pause: () => run('docker', ['pause', id]),
      unpause: () => {
        try {
          run('docker', ['unpause', id])
        } catch {
          /* not paused */
        }
      },
      stop: () => {
        try {
          run('docker', ['rm', '-f', id])
        } catch {
          /* already gone */
        }
      },
    }
  } catch (e) {
    run('docker', ['rm', '-f', id])
    throw e
  }
}

/** Every process an sshd listener started, at any depth: the sessions and what runs in them. */
function sessions(pid: number): number[] {
  let kids: number[] = []
  try {
    kids = run('pgrep', ['-P', String(pid)]).split('\n').filter(Boolean).map(Number)
  } catch {
    return []
  }
  return kids.flatMap((k) => [k, ...sessions(k)])
}

function signal(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(pid, sig)
  } catch {
    /* gone */
  }
}

/** An sshd on 127.0.0.1 as this user, for the ssh transport: the local machine as a target. */
export async function localSshTarget(name = 'box'): Promise<E2ETarget> {
  const dir = tempDir()
  const { key, pub } = keypair(dir)
  const hostKey = join(dir, 'host_ed25519')
  run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', hostKey])
  writeFileSync(join(dir, 'authorized_keys'), `${pub}\n`)
  const port = await freePort()
  const cfg = join(dir, 'sshd_config')
  writeFileSync(
    cfg,
    [
      `Port ${port}`,
      'ListenAddress 127.0.0.1',
      `HostKey ${hostKey}`,
      `AuthorizedKeysFile ${join(dir, 'authorized_keys')}`,
      `PidFile ${join(dir, 'sshd.pid')}`,
      'PasswordAuthentication no',
      'KbdInteractiveAuthentication no',
      'UsePAM no',
      'StrictModes no',
      'PrintMotd no',
      'MaxSessions 64',
      'MaxStartups 64:30:256',
      // as a stock Debian sshd: a variable the client config sends (SendEnv LANG LC_*) is taken
      'AcceptEnv LANG LC_*',
      '',
    ].join('\n'),
  )
  const sshd = existsSync('/usr/sbin/sshd') ? '/usr/sbin/sshd' : 'sshd'
  const child: ChildProcess = spawn(sshd, ['-D', '-e', '-f', cfg], { stdio: ['ignore', 'ignore', 'pipe'] })
  let err = ''
  child.stderr!.on('data', (c) => {
    err += c
  })
  const ssh = sshOpts(port, key)
  const at = `${userInfo().username}@127.0.0.1`
  try {
    await waitSsh(ssh, at, 20_000)
  } catch (e) {
    child.kill('SIGKILL')
    throw new Error(`${(e as Error).message}\nsshd said: ${err}`)
  }
  const scratch = join(dir, 'scratch')
  mkdirSync(scratch)
  const queue = join(dir, 'queue')
  const target = {
    name,
    transport: 'ssh',
    host: at,
    ssh,
    traits: [process.platform],
    dir: join(dir, 'runs'),
    gitDir: join(dir, 'git', 'p.git'),
    env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`, DVITEST_QUEUE_DIR: queue, DVITEST_CACHE_DIR: join(dir, 'cache') },
  }
  return {
    kind: 'ssh-local',
    target,
    sh: (cmd) => run('bash', ['-c', cmd]),
    scratch,
    queue,
    // the listener AND everything it started: an open session goes quiet too, as everything in a
    // paused container does
    pause: () => {
      child.kill('SIGSTOP')
      for (const pid of sessions(child.pid!)) signal(pid, 'SIGSTOP')
    },
    unpause: () => {
      for (const pid of sessions(child.pid!)) signal(pid, 'SIGCONT')
      child.kill('SIGCONT')
    },
    stop: () => {
      child.kill('SIGCONT')
      child.kill('SIGTERM')
    },
  }
}

export async function startTarget(kind: Kind, name = 'box'): Promise<E2ETarget> {
  return kind === 'ssh-local' ? localSshTarget(name) : containerTarget(kind, name)
}
