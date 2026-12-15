// Pins remote runs at function level, with fake transports that count their calls:
// - cell 1, ROUTE: each local-only condition (watch, --ui, -u, coverage, --merge-reports, the target
//   role, a nested run, no targets, DVITEST_LOCAL=1, route "local", a command that is not a run)
//   keeps the run here; CONTROL: the same run with DVITEST_TARGET goes to that target.
// - cell 13, TRAITS: a run that requires a trait goes only to a target that has it; with none, it
//   is local. cell 12b, AUTO: `route: "auto"` sends a run away only when no local slot is free.
// - cell 9, ENV: a credential-like name is refused at config load (the name is printed, never the
//   value), also when listed and also in a target's fixed env; listed plain names travel, unlisted
//   names do not.
// - cells 7 and REV 2 P2-1, THE SEND CHECK: an untracked, not ignored file with a credential-like
//   NAME, or whose CONTENT matches a secret pattern, is found (file and rule, never the value);
//   CONTROL: the same file ignored, or without the token, is not.
// - cell 5, MOVE ONLY BEFORE START: a target that does not answer, is not ready (125) or fails
//   before `started` moves the run to the next target, then local, with one line why; CONTROL: a
//   target that dies AFTER `started` is RED and no second target is called.
// - cell 10, HEALTH: a target that does not answer in time is parked for parkMs and the next one
//   used; while parked it gets no call; CONTROL: a healthy target is not parked.
// - ROUND 9 (S2): a Ctrl-C says "stopped here", and what the server does: with the transport's stop bound
//   once the transport reached its launch step (or the started mark was seen; the ssh transport's bound is its
//   launchers'), without one when it has none; a Ctrl-C during the sync (no launch, no started mark), and
//   CONTROL: before the transport was called, that nothing had started there. ROUND 11: a Ctrl-C while the rtest
//   client runs (its sync, its run) -> the rtest transport reached its launch step; CONTROL: during the history
//   push before it -> not. ROUND 6, the stderr marks: a 64 MiB line with no newline keeps at most 4 KiB; a
//   mark split over chunks is read; CONTROL: a long line ending with the start mark is no mark.
// - ROUND 6b, ONLY A WALLED TARGET TAKES ITS PROGRAMS FROM THE SYSTEM'S FOLDERS: on a host whose git and rsync
//   are only on the session's PATH, a plain ssh target and a plain rtest target set up, push and run; CONTROL: a
//   target with a wrap line there is not ready, and the line names git and rsync. The cells' own system
//   folder, built on a usr-merged host (the same names in /bin and /usr/bin, one a link that leads nowhere):
//   each name once, the first folder's; CONTROL: the same names, none a broken link.
// - ROUND 7: a plain target whose session PATH names that folder by a relative path (from the login folder) still
//   sets up, pushes and runs. A target with a wrap line whose `dir` has a space -> not ready, naming it, nothing
//   sent; CONTROL: a plain path gets past it.
// - ROUND 8: a walled target's `dir` of `~/runs`, `pool=runner` or with a `..` part -> not ready before the set-up,
//   naming it; CONTROL: `dv-runs` and an absolute path get past it.
// - cell 4, EXIT RULES (the result half): a missing report, a garbled one, one from another vitest
//   version, a missing exit code -> not usable, naming what is missing; CONTROL: an intact one is.
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, join, relative } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { checkRemoteOptions, targetEnv } from '../src/remote/config.js'
import { cacheDir, park, parkedUntil } from '../src/remote/health.js'
import { readResult } from '../src/remote/result.js'
import { chooseRoute, type RouteDeps, type RunShape } from '../src/remote/route.js'
import { remoteRun, StderrMarks, type RemoteDeps, type RemoteInput } from '../src/remote/run.js'
import { stoppedLine } from '../src/remote/start.js'
import { prepareSend } from '../src/remote/sendcheck.js'
import { SYSTEM_PATH } from '../src/remote/script.js'
import { sshSeams, targetReceivePack } from '../src/remote/transports.js'
import type { RemoteOptions, Target, Transport, TransportRun } from '../src/remote/types.js'
import { fakeRtest, fakeSsh, withFakeEnv } from './support/fake-tools.js'
import { linkPrograms } from './support/host-tools.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'
import { BLOB, NO_MODULES, RUN, tarOf } from './support/tar.js'

afterAll(cleanupFixtures)

const shape = (o: Partial<RunShape> = {}): RunShape => ({
  watch: false,
  ui: false,
  update: false,
  coverage: false,
  mergeReports: false,
  standalone: false,
  browser: false,
  blobReporter: false,
  command: 'run',
  ...o,
})

const A: Target = { name: 'a', transport: 'rtest', host: 'h-a', traits: ['linux'] }
const B: Target = { name: 'b', transport: 'rtest', host: 'h-b', traits: ['darwin'] }

const deps = (o: Partial<RouteDeps> = {}): RouteDeps => ({
  env: { DVITEST_TARGET: 'a' },
  localTraits: ['linux', 'x64'],
  localSlotFree: async () => true,
  isParked: () => false,
  ...o,
})

describe('cell 1: the run stays local, no question asked', () => {
  const opts: RemoteOptions = { targets: [A, B] }
  const cases: [string, Partial<RunShape>, Record<string, string>, RemoteOptions?][] = [
    ['watch mode', { watch: true }, {}],
    ['--ui', { ui: true }, {}],
    ['a snapshot update (-u)', { update: true }, {}],
    ['coverage', { coverage: true }, {}],
    ['--merge-reports already set', { mergeReports: true }, {}],
    ['--standalone', { standalone: true }, {}],
    ['browser mode', { browser: true }, {}],
    ['a blob reporter given here', { blobReporter: true }, {}],
    ['vitest list', { command: 'list' }, {}],
    ['the target role (we ARE the remote run)', {}, { DVITEST_ROLE: 'target' }],
    ['a nested run (DVITEST_CHILD)', {}, { DVITEST_CHILD: '1' }],
    ['a nested run (DVITEST_QUEUE_HELD)', {}, { DVITEST_QUEUE_HELD: 'normal' }],
    ['DVITEST_LOCAL=1', {}, { DVITEST_LOCAL: '1' }],
    ['no target configured', {}, {}, { targets: [] }],
    ['route "local"', {}, {}, { targets: [A, B], route: 'local' }],
    ['manual route and no DVITEST_TARGET', {}, { DVITEST_TARGET: '' }],
  ]
  for (const [what, s, env, o] of cases) {
    it(what, async () => {
      const r = await chooseRoute(o ?? opts, shape(s), deps({ env: { DVITEST_TARGET: 'a', ...env } }))
      expect(r.kind).toBe('local')
    })
  }

  it('CONTROL: the same run with DVITEST_TARGET goes to that target', async () => {
    const r = await chooseRoute(opts, shape(), deps())
    expect(r).toMatchObject({ kind: 'remote', targets: [{ name: 'a' }] })
  })

  it('DVITEST_TARGET naming no configured target is an error that names the targets', async () => {
    await expect(chooseRoute(opts, shape(), deps({ env: { DVITEST_TARGET: 'zz' } }))).rejects.toThrow(/zz.*a, b/)
  })
})

describe('cell 13: traits', () => {
  it('a run that requires darwin goes only to the darwin target', async () => {
    const o: RemoteOptions = { targets: [A, B], route: 'auto', requires: { traits: ['darwin'] } }
    const r = await chooseRoute(o, shape(), deps({ env: {}, localSlotFree: async () => false }))
    expect(r).toMatchObject({ kind: 'remote', targets: [{ name: 'b' }] })
  })

  it('a trait the local machine lacks sends the run away even with a free local slot', async () => {
    const o: RemoteOptions = { targets: [A, B], route: 'auto', requires: { traits: ['darwin'] } }
    const r = await chooseRoute(o, shape(), deps({ env: {}, localSlotFree: async () => true }))
    expect(r).toMatchObject({ kind: 'remote', targets: [{ name: 'b' }] })
  })

  it('with no target that has the trait, the run is local and says why', async () => {
    const o: RemoteOptions = { targets: [A], route: 'auto', requires: { traits: ['darwin'] } }
    const r = await chooseRoute(o, shape(), deps({ env: {}, localSlotFree: async () => false }))
    expect(r).toMatchObject({ kind: 'local', quiet: false })
    if (r.kind === 'local') expect(r.reason).toMatch(/darwin/)
  })

  it('manual: DVITEST_TARGET naming a target without the trait keeps the run local', async () => {
    const o: RemoteOptions = { targets: [A, B], requires: { traits: ['darwin'] } }
    const r = await chooseRoute(o, shape(), deps({ env: { DVITEST_TARGET: 'a' } }))
    expect(r.kind).toBe('local')
  })
})

describe('cell 12b: auto route', () => {
  const o: RemoteOptions = { targets: [A, B], route: 'auto' }
  it('every local slot held: the run goes to the first healthy target', async () => {
    const r = await chooseRoute(o, shape(), deps({ env: {}, localSlotFree: async () => false }))
    expect(r).toMatchObject({ kind: 'remote', targets: [{ name: 'a' }, { name: 'b' }] })
  })
  it('CONTROL: a local slot free: the run stays local', async () => {
    const r = await chooseRoute(o, shape(), deps({ env: {}, localSlotFree: async () => true }))
    expect(r.kind).toBe('local')
  })
  it('a parked target is skipped', async () => {
    const r = await chooseRoute(o, shape(), deps({ env: {}, localSlotFree: async () => false, isParked: (n) => n === 'a' }))
    expect(r).toMatchObject({ kind: 'remote', targets: [{ name: 'b' }] })
  })
})

describe('cell 9: the env allowlist', () => {
  it('a listed credential-like name is refused at config load, naming it and never its value', () => {
    process.env.MY_TOKEN_FOR_CELL = 'value-that-must-not-print'
    try {
      expect(() => checkRemoteOptions({ targets: [A], env: ['PLAIN', 'MY_TOKEN_FOR_CELL'] })).toThrow(/MY_TOKEN_FOR_CELL/)
      try {
        checkRemoteOptions({ targets: [A], env: ['MY_TOKEN_FOR_CELL'] })
      } catch (e) {
        expect(String((e as Error).message)).not.toContain('value-that-must-not-print')
      }
    } finally {
      delete process.env.MY_TOKEN_FOR_CELL
    }
  })

  it('each credential-like spelling is refused', () => {
    for (const n of ['GH_TOKEN', 'API_KEY', 'MY_SECRET', 'DB_PASSWORD', 'AWS_CREDENTIALS', 'AUTH_HEADER', 'SESSION_ID', 'COOKIE_JAR']) {
      expect(() => checkRemoteOptions({ targets: [A], env: [n] }), n).toThrow(n)
    }
  })

  it("a target's fixed env with a credential-like name is refused too", () => {
    expect(() => checkRemoteOptions({ targets: [{ ...A, env: { NPM_TOKEN: 'x' } }] })).toThrow(/NPM_TOKEN/)
  })

  it('CONTROL: plain names pass', () => {
    expect(() => checkRemoteOptions({ targets: [{ ...A, env: { PLAIN_TARGET: 'x' } }], env: ['PLAIN', 'LOG_LEVEL'] })).not.toThrow()
  })

  it('listed plain names and the base list travel, with their values; unlisted names do not', () => {
    const env = { PLAIN: 'p', LOG_LEVEL: 'debug', TZ: 'UTC', UNLISTED: 'u', HOME: '/h' }
    const got = Object.fromEntries(targetEnv({ env: ['PLAIN', 'LOG_LEVEL', 'NOT_SET'] }, { ...A, env: { FIXED: 'f' } }, env))
    expect(got).toEqual({ TZ: 'UTC', PLAIN: 'p', LOG_LEVEL: 'debug', FIXED: 'f' })
  })

  it('targetEnv never passes a credential-like name, even if config checking was skipped', () => {
    const got = targetEnv({ env: ['MY_TOKEN'] }, A, { MY_TOKEN: 'secret' })
    expect(got).toEqual([])
  })
})

/** The send check of a tree: the one list, staged into a fresh folder and scanned there. */
const sendCheck = (dir: string) => prepareSend(dir, null, tempDir(), tempDir())

function gitRepo(): string {
  const dir = tempDir()
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...a], { cwd: dir, stdio: 'ignore' })
  git('init', '-q')
  writeFileSync(join(dir, '.gitignore'), 'ignored/\n*.log\n')
  writeFileSync(join(dir, 'tracked.txt'), 'tracked\n')
  git('add', '.')
  git('commit', '-q', '-m', 'init')
  return dir
}

// shaped like a real token, made at run time so no token-shaped string is in this file
const FAKE_TOKEN = ['gh', 'p_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('')

describe('cell 7 and P2-1: the send check', () => {
  it('an untracked, not ignored .env is found by its name; the finding names the file and the rule', () => {
    const dir = gitRepo()
    mkdirSync(join(dir, 'sub'))
    writeFileSync(join(dir, 'sub', '.env'), 'X=1\n')
    const r = sendCheck(dir)
    expect(r.findings).toEqual([{ file: 'sub/.env', rule: expect.stringMatching(/name/) }])
  })

  it('CONTROL: the same file ignored is not looked at', () => {
    const dir = gitRepo()
    mkdirSync(join(dir, 'ignored'))
    writeFileSync(join(dir, 'ignored', '.env'), 'X=1\n')
    expect(sendCheck(dir).findings).toEqual([])
  })

  it('each credential-like file name is found', () => {
    const dir = gitRepo()
    const names = ['.env.local', 'server.pem', 'tls.key', 'cert.p12', 'id_rsa', 'id_ed25519.pub', '.npmrc', '.netrc', 'credentials.json', 'my-secret.txt', 'token.txt']
    for (const n of names) writeFileSync(join(dir, n), 'x\n')
    expect(sendCheck(dir).findings.map((f) => f.file).sort()).toEqual([...names].sort())
  })

  it('an untracked notes.md holding a token-shaped string is found by its content, and the value is not in the finding', () => {
    const dir = gitRepo()
    writeFileSync(join(dir, 'notes.md'), `remember: ${FAKE_TOKEN}\n`)
    const r = sendCheck(dir)
    expect(r.findings).toEqual([{ file: 'notes.md', rule: expect.stringMatching(/content/) }])
    expect(JSON.stringify(r)).not.toContain(FAKE_TOKEN)
  })

  it('a private key block is found by its content', () => {
    const dir = gitRepo()
    writeFileSync(join(dir, 'notes.md'), ['-----BEGIN', 'OPENSSH PRIVATE KEY-----', '\nabc\n'].join(' '))
    expect(sendCheck(dir).findings).toHaveLength(1)
  })

  it('CONTROL: the same notes.md without the token is not found', () => {
    const dir = gitRepo()
    writeFileSync(join(dir, 'notes.md'), 'remember: buy milk\n')
    expect(sendCheck(dir).findings).toEqual([])
  })

  it('a link is checked by its own text, never by what it points to', () => {
    const dir = gitRepo()
    const outside = tempDir()
    writeFileSync(join(outside, 'far.txt'), `${FAKE_TOKEN}\n`)
    symlinkSync(join(outside, 'far.txt'), join(dir, 'link.txt'))
    expect(sendCheck(dir).findings).toEqual([])
  })
})

describe('cell 10: the park file', () => {
  it('a parked target stays parked until its time, then is free', () => {
    const dir = tempDir()
    expect(parkedUntil(dir, 'a', 1000)).toBeNull()
    park(dir, 'a', 5000)
    expect(parkedUntil(dir, 'a', 1000)).toBe(5000)
    expect(parkedUntil(dir, 'b', 1000)).toBeNull()
    expect(parkedUntil(dir, 'a', 5001)).toBeNull()
  })
  it('the cache dir: DVITEST_CACHE_DIR, else XDG_CACHE_HOME/dvitest, else ~/.cache/dvitest', () => {
    expect(cacheDir({ DVITEST_CACHE_DIR: '/c' })).toBe('/c')
    expect(cacheDir({ XDG_CACHE_HOME: '/x' })).toBe('/x/dvitest')
    expect(cacheDir({ HOME: '/h' })).toBe('/h/.cache/dvitest')
  })
})

// A fake transport: it counts its calls and plays a scripted part.
type Part = 'ok' | 'no-answer' | 'refused' | 'not-ready' | 'fail-before-start' | 'die-after-start'
function fake(parts: Record<string, Part>, log: string[], result: Buffer): Transport {
  return {
    name: 'fake',
    async probe(t, o) {
      log.push(`probe ${t.name}`)
      if (parts[t.name] === 'no-answer') {
        await new Promise<void>((resolve) => setTimeout(resolve, o.answerMs * 4))
        return
      }
      if (parts[t.name] === 'refused') throw new Error('connection refused')
    },
    async run(r: TransportRun) {
      log.push(`run ${r.target.name}`)
      const p = parts[r.target.name]
      if (p === 'not-ready') {
        r.onStderr(Buffer.from('dvitest: target not ready: no gh on PATH\n'))
        return { code: 125, stdout: Buffer.alloc(0) }
      }
      if (p === 'fail-before-start') return { code: 1, stdout: Buffer.alloc(0) }
      r.onStderr(Buffer.from(`dvitest: started ${r.run}\n`))
      if (p === 'die-after-start') return { code: 255, stdout: Buffer.alloc(0) }
      return { code: 0, stdout: result }
    },
  }
}

const VERSION = '5.1.2'
const goodBlob = (version = VERSION) => JSON.stringify([['1', '2', '3', null, 1, '4'], version, [], [], {}])

function input(targets: Target[], into: string): RemoteInput {
  return {
    opts: { targets, health: { answerMs: 100, parkMs: 60_000 } },
    targets,
    top: '/local/top',
    cwd: '/local/top',
    run: 'r1',
    script: () => 'true',
    // the fake reports list no test file, and neither does this
    expected: [],
    history: null,
    gitDir: () => '/g',
    localVersion: VERSION,
    into,
    send: { dir: '/local/stage', files: [] },
  }
}

function rdeps(t: Transport, o: { parked?: Set<string>; parkLog?: [string, number][]; lines?: string[] } = {}): RemoteDeps {
  return {
    out: (l) => o.lines?.push(l),
    stderr: () => {},
    transportFor: () => t,
    isParked: (n) => o.parked?.has(n) ?? false,
    park: (n, until) => o.parkLog?.push([n, until]),
    now: () => 1000,
    signal: new AbortController().signal,
    ask: async () => ({ fields: {} }),
  }
}

const intact = () => tarOf({ [BLOB]: goodBlob(), rc: '0\n', top: '/target/top', modules: NO_MODULES })

describe('cell 5: a run moves only before it started', () => {
  for (const part of ['refused', 'not-ready', 'fail-before-start'] as const) {
    it(`target a ${part}: the run goes to b, with one line why`, async () => {
      const log: string[] = []
      const lines: string[] = []
      const r = await remoteRun(input([A, B], tempDir()), rdeps(fake({ a: part, b: 'ok' }, log, intact()), { lines }))
      expect(r).toMatchObject({ kind: 'merged', target: 'b' })
      expect(log).toContain('run b')
      expect(lines.filter((l) => l.includes('"a"'))).toHaveLength(1)
    })
  }

  it('every target fails before it started: the run is local, and says why', async () => {
    const log: string[] = []
    const r = await remoteRun(input([A, B], tempDir()), rdeps(fake({ a: 'not-ready', b: 'refused' }, log, intact())))
    expect(r.kind).toBe('local')
  })

  it('CONTROL: a target that dies AFTER it started is RED, names it, and no second target is called', async () => {
    const log: string[] = []
    const r = await remoteRun(input([A, B], tempDir()), rdeps(fake({ a: 'die-after-start', b: 'ok' }, log, intact())))
    expect(r).toMatchObject({ kind: 'red', target: 'a' })
    expect(log).not.toContain('probe b')
    expect(log).not.toContain('run b')
  })
})

describe('cell 10: health', () => {
  it('a target that does not answer in time is parked for parkMs and the next one is used', async () => {
    const log: string[] = []
    const parkLog: [string, number][] = []
    const r = await remoteRun(input([A, B], tempDir()), rdeps(fake({ a: 'no-answer', b: 'ok' }, log, intact()), { parkLog }))
    expect(r).toMatchObject({ kind: 'merged', target: 'b' })
    expect(parkLog).toEqual([['a', 1000 + 60_000]])
    expect(log).not.toContain('run a')
  })

  it('a parked target gets no call at all', async () => {
    const log: string[] = []
    const r = await remoteRun(input([A, B], tempDir()), rdeps(fake({ a: 'ok', b: 'ok' }, log, intact()), { parked: new Set(['a']) }))
    expect(r).toMatchObject({ kind: 'merged', target: 'b' })
    expect(log.filter((l) => l.endsWith(' a'))).toEqual([])
  })

  it('CONTROL: a healthy target is not parked', async () => {
    const parkLog: [string, number][] = []
    const r = await remoteRun(input([A, B], tempDir()), rdeps(fake({ a: 'ok' }, [], intact()), { parkLog }))
    expect(r).toMatchObject({ kind: 'merged', target: 'a' })
    expect(parkLog).toEqual([])
  })
})

describe('cell 4: the result rules', () => {
  const read = (files: Record<string, string>) => readResult(tarOf(files), tempDir(), VERSION, '/local/top', RUN)

  it('CONTROL: an intact result is used, with its exit code', () => {
    const r = read({ [BLOB]: goodBlob(), rc: '1\n', top: '/target/top', modules: NO_MODULES })
    expect(r).toMatchObject({ ok: true, rc: 1 })
  })
  it('no module list, or one that does not parse (round 10: the module net)', () => {
    expect(read({ [BLOB]: goodBlob(), rc: '0\n', top: '/target/top' })).toMatchObject({ ok: false, why: expect.stringMatching(/did not list the modules/) })
    expect(read({ [BLOB]: goodBlob(), rc: '0\n', top: '/target/top', modules: '{"modules":' })).toMatchObject({ ok: false, why: expect.stringMatching(/did not list the modules/) })
  })
  it('no report', () => {
    expect(read({ rc: '0\n', top: '/t' })).toMatchObject({ ok: false, why: expect.stringMatching(/report/) })
  })
  it('nothing at all came back', () => {
    expect(readResult(Buffer.alloc(0), tempDir(), VERSION, '/l', RUN)).toMatchObject({ ok: false })
  })
  it('a garbled report', () => {
    expect(read({ [BLOB]: '{"not a blob', rc: '0\n', top: '/t' })).toMatchObject({ ok: false, why: expect.stringMatching(/report/) })
  })
  it('a report from another vitest version', () => {
    expect(read({ [BLOB]: goodBlob('4.0.0'), rc: '0\n', top: '/t' })).toMatchObject({ ok: false, why: expect.stringMatching(/4\.0\.0/) })
  })
  it('no exit code', () => {
    expect(read({ [BLOB]: goodBlob(), top: '/t' })).toMatchObject({ ok: false, why: expect.stringMatching(/exit code/) })
  })
  it("the target's root is rewritten to the local root in the report", () => {
    const r = read({ [BLOB]: JSON.stringify([['1', '3'], VERSION, '/target/top/tests/a.test.mjs', ['4'], { filepath: '2', projectName: '5' }, '']), rc: '0\n', top: '/target/top', modules: NO_MODULES })
    if (!r.ok) throw new Error(r.why)
    expect(readFileSync(join(r.blobDir, `${RUN}.json`), 'utf8')).toContain('/local/top/tests/a.test.mjs')
    expect(readFileSync(join(r.blobDir, `${RUN}.json`), 'utf8')).not.toContain('/target/top')
    // round 7: the files it lists, rewritten too
    expect(r.files).toEqual([{ project: '', file: '/local/top/tests/a.test.mjs' }])
  })

  it('round 7: a report that does not list its files the way vitest 5 writes them is not whole', () => {
    expect(read({ [BLOB]: JSON.stringify([['1', '2'], VERSION, '/target/top/tests/a.test.mjs']), rc: '0\n', top: '/target/top', modules: NO_MODULES })).toEqual({ ok: false, why: `the test report ${RUN}.json does not list its test files` })
  })
})

describe('the forwarded command line', () => {
  it("the target runs the same entry and arguments, without this side's reporters and output files", async () => {
    const { targetCommand } = await import('../src/remote/script.js')
    const argv = ['/n/node', '/p/node_modules/vitest/vitest.mjs', 'run', '--root', '/p', '--reporter=json', '--reporter', 'verbose', '--outputFile.json=/p/r.json', '--outputFile', '/p/x', '-t', 'name', 'tests/a']
    expect(targetCommand(argv)).toEqual(['/p/node_modules/vitest/vitest.mjs', 'run', '--root', '/p', '-t', 'name', 'tests/a'])
  })
  it('a bare vitest (no TTY: run mode) gets `run` there', async () => {
    const { targetCommand } = await import('../src/remote/script.js')
    expect(targetCommand(['/n/node', '/p/vitest.mjs', 'tests/a'])).toEqual(['/p/vitest.mjs', 'run', 'tests/a'])
  })
  it("a word naming a path in the tree names the target's copy, and every word is quoted", async () => {
    const { mapWord, shellQuote } = await import('../src/remote/script.js')
    expect(mapWord('/top/x y/a.test.ts', '/top')).toBe(`"$T"'/x y/a.test.ts'`)
    expect(mapWord('--root=/top', '/top')).toBe(`--root="$T"`)
    expect(mapWord("it's", '/top')).toBe(`'it'\\''s'`)
    expect(shellQuote('$(rm -rf x)')).toBe(`'$(rm -rf x)'`)
  })
  it('the filters come from the command line; a line that cannot be read gives null', async () => {
    const { cliFilters, commandOf } = await import('../src/remote/start.js')
    expect(cliFilters(['/n/node', '/p/vitest.mjs', 'run', '--root', '/p', 'tests/a', 'tests/b'])).toEqual(['tests/a', 'tests/b'])
    expect(commandOf(['/n/node', '/p/vitest.mjs', 'list'], false)).toBe('list')
    expect(commandOf(['/n/node', '/p/vitest.mjs', 'tests/a'], false)).toBe('run')
    expect(commandOf(['/n/node', '/p/my-script.mjs'], false)).toBeNull()
  })
})

describe('the target script', () => {
  it('a sha that cannot be passed on is refused; a branch name is quoted, whatever it holds', async () => {
    const { targetScript } = await import('../src/remote/script.js')
    const parts = { run: 'r', up: '.', requires: {}, install: undefined, env: [] as [string, string][], localTop: '/t', command: ['node', 'v'] }
    const sha = 'a'.repeat(40)
    expect(() => targetScript({ ...parts, history: { gitDir: '/g', branch: 'main', head: 'HEAD; true', base: null } })).toThrow(/sha/)
    expect(targetScript({ ...parts, history: { gitDir: '/g', branch: 'x;rm -rf /', head: sha, base: null } })).toContain(`'refs/heads/x;rm -rf /'`)
    // CONTROL
    expect(targetScript({ ...parts, history: { gitDir: '/g', branch: 'feat/x', head: sha, base: { name: 'main', sha } } })).toContain('refs/heads/feat/x')
  })
  it('the env values are quoted: a value cannot run a command', async () => {
    const { targetScript } = await import('../src/remote/script.js')
    const s = targetScript({ run: 'r', up: '.', history: null, requires: {}, install: undefined, env: [['TZ', '$(touch /tmp/pwned)']], localTop: '/t', command: ['node', 'v'] })
    expect(s).toContain(`export TZ='$(touch /tmp/pwned)'`)
  })
})

// REVIEW ROUND 1 (function level, with a fake ssh that runs the command here: test/support/fake-ssh.sh)
const FAKE_SSH = fakeSsh()

/** Run `fn` with these variables set in this process (the transports pass process.env on). */
async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  return withFakeEnv(vars, fn)
}

/** A run request for the real ssh/rtest transports: a tree of one file, staged as sent. */
function sshRequest(o: { run: string; script?: string; answerMs?: number; transport?: 'ssh' | 'rtest'; rtest?: string; history?: boolean; wrap?: string[]; dir?: string }): TransportRun {
  // rtest is given the folder that HOLDS the staged copy (its git lists what is ignored there): a folder of its
  // own, never the temp root other cells write into at the same time
  const top = o.transport === 'rtest' ? join(tempDir(), 'proj') : tempDir()
  mkdirSync(top, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: top })
  writeFileSync(join(top, 'notes.txt'), 'work in progress\n')
  let history: TransportRun['history'] = null
  if (o.history === true) {
    execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'h'], { cwd: top })
    history = { head: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: top, encoding: 'utf8' }).trim(), base: null, repo: join(top, '.git') }
  }
  return {
    target: { name: 'box', transport: o.transport ?? 'ssh', host: 'h', ssh: [FAKE_SSH], rtest: o.rtest, ...(o.wrap === undefined ? {} : { wrap: o.wrap }), ...(o.dir === undefined ? {} : { dir: o.dir }) },
    run: o.run,
    top,
    cwd: top,
    script: o.script ?? 'true',
    history,
    gitDir: '.dvitest/git/k.git',
    signal: new AbortController().signal,
    onStderr: () => {},
    answerMs: o.answerMs ?? 30_000,
    send: { dir: top, files: ['notes.txt'] },
  } as TransportRun
}

describe('round 1, P1-3: every ssh call carries a keepalive bound by answerMs', () => {
  it('the ssh transport: the probe, the history, the tree and the run', async () => {
    const { sshTransport } = await import('../src/remote/transports.js')
    const home = tempDir()
    const log = join(home, 'ssh.log')
    await withEnv({ FAKE_HOME: home, FAKE_SSH_LOG: log }, async () => {
      const r = sshRequest({ run: `${Date.now()}-1-ka`, answerMs: 6_000, history: true })
      await sshTransport().probe(r.target, { answerMs: 6_000, signal: new AbortController().signal })
      const res = await sshTransport().run(r)
      expect(res.code).toBe(0)
    })
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean)
    expect(calls.length).toBeGreaterThanOrEqual(5)
    // the history push went through it too
    expect(calls.some((c) => c.includes(targetReceivePack(false)))).toBe(true)
    for (const c of calls) {
      expect(c).toContain('ServerAliveInterval=2')
      expect(c).toContain('ServerAliveCountMax=3')
      // round 2, P1-C: never a connection shared by the user's config, and a bounded connect
      expect(c).toContain('ControlMaster=no')
      expect(c).toContain('ControlPath=none')
      expect(c).toContain('ConnectTimeout=6')
    }
  })

  it('the rtest transport hands the same options to rtest (RTEST_SSH), with its connection sharing off', async () => {
    const { rtestTransport } = await import('../src/remote/transports.js')
    const home = tempDir()
    const log = join(home, 'rtest.log')
    await withEnv({ FAKE_HOME: home, FAKE_RTEST_LOG: log }, async () => {
      await rtestTransport().run(sshRequest({ run: `${Date.now()}-1-kr`, answerMs: 30_000, transport: 'rtest', rtest: fakeRtest() }))
    })
    const text = readFileSync(log, 'utf8')
    expect(text).toMatch(/RTEST_SSH=.*ServerAliveInterval=10/)
    expect(text).toMatch(/RTEST_SSH=.*ServerAliveCountMax=3/)
    expect(text).toContain('RTEST_NO_MUX=1')
    expect(text).toMatch(/RTEST_SSH=.*ControlMaster=no/)
    expect(text).toMatch(/RTEST_SSH=.*ControlPath=none/)
    expect(text).toMatch(/RTEST_SSH=.*ConnectTimeout=30/)
  })
})

describe('round 1, P2-2: the ssh transport leaves no tree behind', () => {
  it('a run folder left by a connection lost after the sync is gone after the next start; CONTROL: a live run and a young one are kept', async () => {
    const { sshTransport } = await import('../src/remote/transports.js')
    const home = tempDir()
    const runs = join(home, 'dv-runs')
    // dvitest#20: the runs folder an older dvitest used is not this one; its janitor leaves it alone
    const old = join(home, '.dvitest', 'runs')
    mkdirSync(join(old, '1000-7-old'), { recursive: true })
    // the default runs folder is dvitest's: it holds dvitest's mark (a run made it)
    mkdirSync(runs)
    writeFileSync(join(runs, '.dvitest-runs'), '')
    // a live run (its pid file names this process) and a young one (still syncing) of other starts
    mkdirSync(join(runs, '1500-9-live'), { recursive: true })
    writeFileSync(join(runs, '1500-9-live.pid'), `${process.pid}\n`)
    const young = `${Date.now()}-9-young`
    mkdirSync(join(runs, young))
    await withEnv({ FAKE_HOME: home }, async () => {
      // the connection is lost on the run's own call, after the tree arrived
      const lost = await withEnv({ FAKE_SSH_DROP: '"$D.pid"' }, () => sshTransport().run(sshRequest({ run: '1000-1-aaa' })))
      expect(lost.code).toBe(255)
      expect(readdirSync(runs)).toContain('1000-1-aaa')
      const next = await sshTransport().run(sshRequest({ run: `${Date.now()}-2-bbb` }))
      expect(next.code).toBe(0)
    })
    const left = readdirSync(runs).sort()
    expect(left).not.toContain('1000-1-aaa')
    expect(left).toEqual(['.dvitest-runs', '1500-9-live', '1500-9-live.pid', young].sort())
    expect(readdirSync(old)).toEqual(['1000-7-old'])
  })
})

/** dvitest#20: a path part dvitest picks for a run is plain: no leading "." (a git ref part may not start with one) and
 *  no "test" (a suite may refuse a path that holds it: an eval that keeps the word from its model). */
const plain = (part: string): boolean => !part.startsWith('.') && !/test/i.test(part)

describe('dvitest#20: the folders dvitest picks for a run are plain', () => {
  it('the ssh transport with no dir: the run runs under ~/dv-runs/<run>, and each part dvitest picked is plain; CONTROL: the old default is not', async () => {
    const { sshTransport } = await import('../src/remote/transports.js')
    const home = tempDir()
    const out = join(tempDir(), 'pwd.txt')
    const run = `${Date.now()}-3-plain`
    const r = sshRequest({ run, script: `pwd -P > '${out}'` })
    const res = await withEnv({ FAKE_HOME: home }, () => sshTransport().run(r))
    expect(res.code).toBe(0)
    const parts = relative(realpathSync(home), readFileSync(out, 'utf8').trim()).split('/')
    expect(parts).toEqual(['dv-runs', run, basename(r.send.dir)])
    expect(parts.slice(0, 2).filter((p) => !plain(p))).toEqual([])
    expect(['.dvitest', 'runs'].filter((p) => !plain(p))).toEqual(['.dvitest'])
  })

  it("the default ~/dv-runs that dvitest did not make (it holds other files, or is a link): not ready, the line names it, and nothing in it changes; CONTROL: a new or empty one is made dvitest's, and a set `dir` is used as it is", async () => {
    const { sshTransport } = await import('../src/remote/transports.js')
    const go = async (home: string, dir?: string): Promise<{ code: number; err: string }> => {
      let err = ''
      const r = sshRequest({ run: `${Date.now()}-5-own` })
      const res = await withEnv({ FAKE_HOME: home }, () => sshTransport().run({ ...r, target: { ...r.target, dir }, onStderr: (b: Buffer) => (err += b.toString()) }))
      return { code: res.code, err }
    }
    // a user's own folder, with an old digit-led folder the janitor would take for a run's
    const home = tempDir()
    mkdirSync(join(home, 'dv-runs', '2024-photos'), { recursive: true })
    chmodSync(join(home, 'dv-runs'), 0o755)
    const theirs = await go(home)
    expect(theirs.code, theirs.err).toBe(125)
    expect(theirs.err).toMatch(/dv-runs holds files dvitest did not make/)
    expect(theirs.err.match(/target not ready/g) ?? [], 'the reason once, with no second prefix').toHaveLength(1)
    expect(theirs.err).toContain('the target could not make the run folder or keep the history (~/dv-runs holds files dvitest did not make; move them, or set dir)')
    expect(readdirSync(join(home, 'dv-runs'))).toEqual(['2024-photos'])
    expect(statSync(join(home, 'dv-runs')).mode & 0o777).toBe(0o755)
    // one it cannot list is not taken for empty
    const shut = tempDir()
    mkdirSync(join(shut, 'dv-runs', '2024-x'), { recursive: true })
    chmodSync(join(shut, 'dv-runs'), 0o300)
    const unread = await go(shut)
    chmodSync(join(shut, 'dv-runs'), 0o700)
    expect(unread.code, unread.err).toBe(125)
    expect(unread.err).toMatch(/dv-runs cannot be read/)
    expect(readdirSync(join(shut, 'dv-runs'))).toEqual(['2024-x'])
    // a mark that is a link is no mark, and its target is not written
    const fake = tempDir()
    mkdirSync(join(fake, 'dv-runs', '2024-y'), { recursive: true })
    const precious = join(tempDir(), 'precious.txt')
    writeFileSync(precious, 'keep\n')
    symlinkSync(precious, join(fake, 'dv-runs', '.dvitest-runs'))
    const marked = await go(fake)
    expect(marked.code, marked.err).toBe(125)
    expect(readFileSync(precious, 'utf8')).toBe('keep\n')
    expect(readdirSync(join(fake, 'dv-runs')).sort()).toEqual(['.dvitest-runs', '2024-y'])
    // two first runs: the other wrote its mark and its run folder between this run's look and its listing; this run
    // goes (the state it then sees: the mark, and a run folder)
    // (an `ls` first on PATH makes the other run's mark and run folder as this run lists the folder)
    const racing = tempDir()
    mkdirSync(join(racing, 'dv-runs'))
    const bin = tempDir()
    const other = `${Date.now()}-8-other`
    writeFileSync(join(bin, 'ls'), `#!/bin/sh\nd=${JSON.stringify(join(racing, 'dv-runs'))}\n: > "$d/.dvitest-runs"\nmkdir -p "$d/${other}"\nexec /bin/ls "$@"\n`, { mode: 0o755 })
    const raced = await withEnv({ PATH: `${bin}:${process.env.PATH ?? ''}` }, () => go(racing))
    expect(raced.code, raced.err).toBe(0)
    expect(readdirSync(join(racing, 'dv-runs'))).toContain(other)
    // a link in its place, to a folder of the user's
    const linked = tempDir()
    const elsewhere = tempDir()
    mkdirSync(join(elsewhere, '2024-notes'))
    symlinkSync(elsewhere, join(linked, 'dv-runs'))
    const link = await go(linked)
    expect(link.code, link.err).toBe(125)
    expect(link.err).toMatch(/dv-runs is a link/)
    expect(readdirSync(elsewhere)).toEqual(['2024-notes'])
    // CONTROL: none yet, and an empty one: made dvitest's, and the run goes. The mark is there BEFORE the run folder (a
    // `mkdir` first on PATH looks), so a run that comes at the same time never sees a run folder with no mark
    const fresh = tempDir()
    const seen = join(tempDir(), 'mkdir.log')
    const shim = tempDir()
    writeFileSync(join(shim, 'mkdir'), `#!/bin/sh\nfor a; do case $a in */dv-runs/[0-9]*) if [ -e "\${a%/*}/.dvitest-runs" ]; then echo mark >> ${JSON.stringify(seen)}; else echo none >> ${JSON.stringify(seen)}; fi ;; esac; done\nexec /bin/mkdir "$@"\n`, { mode: 0o755 })
    expect((await withEnv({ PATH: `${shim}:${process.env.PATH ?? ''}` }, () => go(fresh))).code).toBe(0)
    expect(readFileSync(seen, 'utf8')).toBe('mark\n')
    expect(readdirSync(join(fresh, 'dv-runs'))).toContain('.dvitest-runs')
    const empty = tempDir()
    mkdirSync(join(empty, 'dv-runs'))
    expect((await go(empty)).code).toBe(0)
    // CONTROL: a set dir holding other files is the user's choice, used as before
    const set = tempDir()
    mkdirSync(join(set, 'mine', 'notes'), { recursive: true })
    const chosen = await go(set, 'mine')
    expect(chosen.code, chosen.err).toBe(0)
    expect(readdirSync(join(set, 'mine'))).toContain('notes')
  })

  it("a project folder with the temp folder's name: not ready, and the line names why; CONTROL: another name runs", async () => {
    const { sshTransport } = await import('../src/remote/transports.js')
    const { targetScript, TMP_NAME } = await import('../src/remote/script.js')
    expect(TMP_NAME).toBe('run-tmp')
    expect(plain(TMP_NAME)).toBe(true)
    const once = async (name: string): Promise<{ code: number; err: string }> => {
      const top = join(tempDir(), name)
      mkdirSync(top)
      writeFileSync(join(top, 'notes.txt'), 'n\n')
      const run = `${Date.now()}-4-${name}`
      const script = targetScript({ run, up: '.', history: null, requires: {}, install: undefined, env: [], localTop: top, command: ['true'] })
      let err = ''
      const r = { ...sshRequest({ run, script }), top, cwd: top, send: { dir: top, files: ['notes.txt'] } }
      const res = await withEnv({ FAKE_HOME: tempDir() }, () => sshTransport().run({ ...r, onStderr: (b: Buffer) => (err += b.toString()) }))
      return { code: res.code, err }
    }
    const same = await once('run-tmp')
    expect(same.code, same.err).toBe(125)
    expect(same.err).toContain(`the project's folder is named ${TMP_NAME}`)
    const other = await once('proj')
    expect(other.err).not.toContain("the project's folder is named")
    expect(other.code, other.err).toBe(0)
  })
})

describe('round 1, P3-a: a target script killed by SIGKILL prints no value', () => {
  it('the ssh transport: no variable value on stderr', async () => {
    const { sshTransport } = await import('../src/remote/transports.js')
    const { targetScript } = await import('../src/remote/script.js')
    const home = tempDir()
    const top = tempDir()
    const script = targetScript({
      run: '1-2-a',
      up: '.',
      history: null,
      requires: {},
      install: undefined,
      env: [['C4_PLAIN', 'CANARY-plain-123']],
      localTop: top,
      command: ['bash', '-c', 'kill -KILL $PPID; sleep 1'],
    })
    let err = ''
    await withEnv({ FAKE_HOME: home }, async () => {
      const r = sshRequest({ run: '1-2-a', script })
      await sshTransport().run({ ...r, onStderr: (b) => (err += b.toString()) })
    })
    expect(err).not.toContain('CANARY-plain-123')
  })
})

describe('round 1, P2-4: the result tar never writes outside its folder', () => {
  /** A ustar header (and body) of one entry. */
  function entry(name: string, body: string, type: string, link = ''): Buffer {
    const h = Buffer.alloc(512)
    h.write(name, 0, 100, 'utf8')
    h.write('0000644\0', 100)
    h.write('0000000\0', 108)
    h.write('0000000\0', 116)
    h.write(`${Buffer.byteLength(body).toString(8).padStart(11, '0')}\0`, 124)
    h.write('00000000000\0', 136)
    h.write('        ', 148)
    h.write(type, 156)
    h.write(link, 157, 100, 'utf8')
    h.write('ustar\0', 257)
    h.write('00', 263)
    let sum = 0
    for (const b of h) sum += b
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148)
    const pad = Buffer.alloc(Math.ceil(Buffer.byteLength(body) / 512) * 512)
    pad.write(body)
    return Buffer.concat([h, pad])
  }
  // the link and the hard link carry THIS RUN's report name, after the real report: only the type
  // filter of the untar keeps them from replacing it (as an empty report, which does not parse)
  it('`blob/../../escape.json` (a valid report), and a link and a hard link named as this run’s report: the result is refused whole, nothing written (CONTROL, a plain result merges: result-untrusted.test.ts)', () => {
    const parent = tempDir()
    const into = join(parent, 'into')
    mkdirSync(into)
    const tar = Buffer.concat([
      entry('blob/../../escape.json', goodBlob(), '0'),
      entry(BLOB, goodBlob(), '0'),
      entry(BLOB, '', '2', join(parent, 'linked.json')),
      entry(BLOB, '', '1', '../../hard.json'),
      entry('rc', '0\n', '0'),
      entry('top', '/target/top\n', '0'),
      entry('modules', NO_MODULES, '0'),
      Buffer.alloc(1024),
    ])
    const r = readResult(tar, into, VERSION, '/local/top', RUN)
    expect(r).toMatchObject({ ok: false, why: expect.stringMatching(/^the result is refused: an entry outside the result folder/) })
    expect(readdirSync(parent).sort()).toEqual(['into'])
    expect(readdirSync(into)).toEqual([])
  })
  it('a run id that is not a plain name (`../../esc`): its report is not read, and nothing is written outside', () => {
    const parent = tempDir()
    const into = join(parent, 'into')
    mkdirSync(into)
    const tar = Buffer.concat([entry('blob/../../esc.json', goodBlob(), '0'), entry('rc', '0\n', '0'), entry('top', '/target/top\n', '0'), entry('modules', NO_MODULES.replace(RUN, '../../esc'), '0'), Buffer.alloc(1024)])
    expect(readResult(tar, into, VERSION, '/local/top', '../../esc')).toMatchObject({ ok: false, why: expect.stringMatching(/^the result is refused: /) })
    expect(readdirSync(parent).sort()).toEqual(['into'])
  })
})

describe('round 1, P2-3: a branch name is quoted, never run', () => {
  it('executing the script built for branch `x;touch CANARY` creates no CANARY', async () => {
    const { targetScript } = await import('../src/remote/script.js')
    const work = tempDir()
    const g = join(work, 'g.git')
    execFileSync('git', ['init', '-q', '--bare', g])
    const tree = join(work, 'tree')
    mkdirSync(tree)
    const sha = 'a'.repeat(40)
    let script = ''
    try {
      script = targetScript({ run: 'r', up: '.', requires: {}, install: undefined, env: [], localTop: '/t', command: ['true'], history: { gitDir: g, branch: 'x;touch CANARY', head: sha, base: null } })
    } catch {
      script = ''
    }
    if (script !== '') {
      try {
        execFileSync('bash', ['-c', script], { cwd: tree, stdio: 'ignore' })
      } catch {
        /* the history cannot be set up: not ready */
      }
    }
    expect(readdirSync(tree).filter((f) => f.includes('CANARY'))).toEqual([])
    expect(readdirSync(work).filter((f) => f.includes('CANARY'))).toEqual([])
  })
})

describe('round 1: the target is asked, and parked, by the run loop', () => {
  it('P2-1: each target is asked before any call to it; a refused one is skipped; CONTROL: an admitted first target is the only one asked', async () => {
    const log: string[] = []
    const asked: string[] = []
    const ask = (refuse: string[]) => async (t: Target) => {
      asked.push(t.name)
      log.push(`ask ${t.name}`)
      return refuse.includes(t.name) ? { fields: {}, refuse: `no run goes to ${t.name}` } : { fields: {} }
    }
    const r = await remoteRun(input([A, B], tempDir()), { ...rdeps(fake({ a: 'ok', b: 'ok' }, log, intact())), ask: ask(['a']) } as RemoteDeps)
    expect(r).toMatchObject({ kind: 'merged', target: 'b' })
    expect(log).toEqual(['ask a', 'ask b', 'probe b', 'run b'])
    const all: string[] = []
    const refused = await remoteRun(input([A, B], tempDir()), { ...rdeps(fake({ a: 'ok', b: 'ok' }, all, intact())), ask: async () => ({ fields: {}, refuse: 'no' }) } as RemoteDeps)
    expect(refused).toMatchObject({ kind: 'refused' })
    expect(all).toEqual([])
    asked.length = 0
    const ok = await remoteRun(input([A, B], tempDir()), { ...rdeps(fake({ a: 'ok', b: 'ok' }, [], intact())), ask: ask([]) } as RemoteDeps)
    expect(ok).toMatchObject({ kind: 'merged', target: 'a' })
    expect(asked).toEqual(['a'])
  })

  it('P1-3: a connection lost after the start is RED and parks the target; CONTROL: a whole result parks nothing', async () => {
    const parkLog: [string, number][] = []
    const r = await remoteRun(input([A, B], tempDir()), rdeps(fake({ a: 'die-after-start' }, [], intact()), { parkLog }))
    expect(r).toMatchObject({ kind: 'red', target: 'a' })
    expect(parkLog).toEqual([['a', 1000 + 60_000]])
    const none: [string, number][] = []
    await remoteRun(input([A], tempDir()), rdeps(fake({ a: 'ok' }, [], intact()), { parkLog: none }))
    expect(none).toEqual([])
  })
})

describe('round 1, A-1: variable values go through the content scan', () => {
  it('a value shaped like a credential is found, naming the variable and the rule, never the value; CONTROL: a plain one is not', async () => {
    const { scanValues } = await import('../src/remote/sendcheck.js')
    const found = scanValues([['C4_URL', 'postgres://app:c4-secret-pw@db/x'], ['C4_PLAIN', 'plain']])
    expect(found).toEqual([{ name: 'C4_URL', rule: 'content: credential in a URL' }])
    expect(JSON.stringify(found)).not.toContain('c4-secret-pw')
    expect(scanValues([['C4_PLAIN', 'plain'], ['TZ', 'UTC']])).toEqual([])
  })
})

describe('round 9, S2: what a Ctrl-C says (no answer is waited for)', () => {
  it('the line says what was done here and what the server does, with its bound when the transport has one', () => {
    expect(stoppedLine('box', { withinS: 15 })).toBe('dvitest: stopped here; the server ends the run on target "box" within 15 s')
    expect(stoppedLine('box', {})).toBe('dvitest: stopped here; the server on target "box" was asked to end the run')
    expect(stoppedLine('box')).toBe('dvitest: stopped here; nothing had started on target "box"')
  })
  for (const withinS of [7, undefined]) {
    it(`the transport's bound reaches the outcome once the run started there, its started mark seen (${withinS === undefined ? 'none' : `${withinS} s`})`, async () => {
      const ctl = new AbortController()
      const t: Transport = {
        name: 'fake',
        ...(withinS === undefined ? {} : { stopWithinS: withinS }),
        async probe() {},
        async run(r: TransportRun) {
          r.onStderr(Buffer.from(`dvitest: started ${r.run}\n`))
          ctl.abort()
          return { code: 143, stdout: Buffer.alloc(0) }
        },
      }
      const r = await remoteRun(input([A], tempDir()), { ...rdeps(t), signal: ctl.signal })
      expect(r).toMatchObject({ kind: 'stopped', target: 'a', ending: withinS === undefined ? {} : { withinS } })
    })
  }
  it('a Ctrl-C after the transport reached the launch step, before the started mark (the install runs): the ending, with the bound', async () => {
    const ctl = new AbortController()
    const t: Transport = {
      name: 'fake',
      stopWithinS: 7,
      async probe() {},
      async run() {
        ctl.abort()
        return { code: 130, stdout: Buffer.alloc(0), launched: true }
      },
    }
    const r = await remoteRun(input([A], tempDir()), { ...rdeps(t), signal: ctl.signal })
    expect(r).toMatchObject({ kind: 'stopped', target: 'a', ending: { withinS: 7 } })
  })
  it('a Ctrl-C while the transport syncs (called, but the launch step not reached, no started mark): no ending', async () => {
    const ctl = new AbortController()
    const t: Transport = {
      name: 'fake',
      stopWithinS: 7,
      async probe() {},
      async run() {
        ctl.abort()
        return { code: 130, stdout: Buffer.alloc(0) }
      },
    }
    const r = await remoteRun(input([A], tempDir()), { ...rdeps(t), signal: ctl.signal })
    expect(r).toMatchObject({ kind: 'stopped', target: 'a' })
    expect('ending' in r).toBe(false)
  })
  it('CONTROL: a Ctrl-C before the transport was called: no ending', async () => {
    const ctl = new AbortController()
    ctl.abort()
    const t: Transport = { name: 'fake', stopWithinS: 7, async probe() {}, async run() { throw new Error('not called') } }
    const r = await remoteRun(input([A], tempDir()), { ...rdeps(t), signal: ctl.signal })
    expect(r).toMatchObject({ kind: 'stopped', target: 'a' })
    expect('ending' in r).toBe(false)
  })
  it('the ssh transport\'s bound is its launchers\' stop bound', async () => {
    const { sshTransport, sshSeams } = await import('../src/remote/transports.js')
    expect(sshTransport().stopWithinS).toBe(sshSeams.stopGraceS)
    expect(sshSeams.stopGraceS).toBe(15)
  })
})

describe('round 6, P2-3: the marks on stderr, read with bounded memory', () => {
  const RUN_ID = 'r1'
  it('a 64 MiB line with no newline: what is kept of it stays small; a mark after it is still read', () => {
    const m = new StderrMarks(`dvitest: started ${RUN_ID}`, `dvitest: failed ${RUN_ID}`)
    const mib = 'x'.repeat(1 << 20)
    for (let i = 0; i < 64; i++) m.push(mib)
    expect(m.kept()).toBeLessThanOrEqual(4096)
    m.push(`\ndvitest: started ${RUN_ID}\n`)
    expect(m.started).toBe(true)
  })
  it('a mark split over two chunks is read: the start, a failure, a not-ready line', () => {
    const m = new StderrMarks(`dvitest: started ${RUN_ID}`, `dvitest: failed ${RUN_ID}`)
    m.push('dvitest: sta')
    m.push(`rted ${RUN_ID}\nsome output\ndvitest: fai`)
    m.push(`led ${RUN_ID}\ndvitest: target not re`)
    m.push('ady: no gh on PATH\n')
    expect(m.started).toBe(true)
    expect(m.failed).toBe(true)
    expect(m.notReady).toBe('no gh on PATH')
  })
  it('CONTROL: a long line that ends with the start mark is not the start mark', () => {
    const m = new StderrMarks(`dvitest: started ${RUN_ID}`, `dvitest: failed ${RUN_ID}`)
    m.push('y'.repeat(10_000))
    m.push(`dvitest: started ${RUN_ID}\n`)
    expect(m.started).toBe(false)
  })
})

describe('round 6b: only a target with a wrap line takes git, rsync and bash from the system folders', () => {
  /** A host whose system folders hold everything but git and rsync, and whose login shell puts a folder that holds
   *  them first on its PATH (its rc file; a git from a package manager, as many hosts have). */
  let host: { sys: string; rc: string } | undefined
  const sessionTools = (): { sys: string; rc: string } => {
    if (host !== undefined) return host
    const root = tempDir()
    const sys = join(root, 'sys')
    const sess = join(root, 'sess')
    mkdirSync(sess)
    linkPrograms(SYSTEM_PATH.split(':'), sys, (n) => n.startsWith('git') || n.startsWith('rsync'))
    for (const n of ['git', 'rsync']) symlinkSync(execFileSync('/bin/sh', ['-c', `command -v ${n}`], { encoding: 'utf8' }).trim(), join(sess, n))
    const rc = join(root, 'rc')
    writeFileSync(rc, `export PATH=${JSON.stringify(`${sess}:${sys}`)}\n`)
    host = { sys, rc }
    return host
  }
  /** A usr-merged host's system folders: /bin is a link to /usr/bin, so each name is in both; `broken`
   *  adds a program that is a link leading nowhere (as a package can leave behind). */
  const usrMerged = (broken: boolean): string[] => {
    const root = tempDir()
    const usrBin = join(root, 'usr', 'bin')
    mkdirSync(usrBin, { recursive: true })
    writeFileSync(join(usrBin, 'prog'), '#!/bin/sh\n')
    chmodSync(join(usrBin, 'prog'), 0o755)
    if (broken) symlinkSync(join(root, 'usr', 'lib', 'gone'), join(usrBin, 'left-behind'))
    symlinkSync(usrBin, join(root, 'bin'))
    return [usrBin, join(root, 'bin')]
  }
  it("the cells' system folder from a usr-merged host with a link that leads nowhere: each name once, the first folder's", () => {
    const [usrBin, bin] = usrMerged(true)
    const into = linkPrograms([usrBin!, bin!], join(tempDir(), 'sys'))
    expect(readdirSync(into).sort()).toEqual(['left-behind', 'prog'])
    expect(readlinkSync(join(into, 'left-behind'))).toBe(join(usrBin!, 'left-behind'))
  })
  it("CONTROL: the same names in both folders, none a broken link: each name once", () => {
    const [usrBin, bin] = usrMerged(false)
    expect(readdirSync(linkPrograms([usrBin!, bin!], join(tempDir(), 'sys')))).toEqual(['prog'])
  })
  it("a name the cell leaves out is not in its system folder (a host's real systemd-run)", () => {
    const [usrBin] = usrMerged(false)
    writeFileSync(join(usrBin!, 'systemd-run'), '#!/bin/sh\n')
    expect(readdirSync(linkPrograms([usrBin!], join(tempDir(), 'sys'), (n) => n === 'systemd-run'))).toEqual(['prog'])
  })
  /** The ref the history push leaves on the target for run `run`, or ''. */
  const pushed = (home: string, run: string): string => {
    try {
      return execFileSync('git', ['--git-dir', join(home, '.dvitest/git/k.git'), 'rev-parse', '--verify', '-q', `refs/dvitest/${run}/head`], { encoding: 'utf8' }).trim()
    } catch {
      return ''
    }
  }

  it('a plain ssh target: the setup, the history push, the sync and the run work with git and rsync only on the session PATH', async () => {
    const { sshTransport } = await import('../src/remote/transports.js')
    const { sys, rc } = sessionTools()
    const home = tempDir()
    const run = `${Date.now()}-6-plain`
    const r = sshRequest({ run, history: true })
    let err = ''
    const res = await withSystemPath(sys, () => withEnv({ FAKE_HOME: home, FAKE_SSH_RC: rc }, () => sshTransport().run({ ...r, onStderr: (b: Buffer) => (err += b.toString()) })))
    expect(err).not.toContain('not ready')
    expect(res.code, err).toBe(0)
    expect(pushed(home, run)).toBe(r.history!.head)
  })

  it('a plain rtest target: the setup and the history push work with git only on the session PATH, and the client runs', async () => {
    const { rtestTransport } = await import('../src/remote/transports.js')
    const { sys, rc } = sessionTools()
    const home = tempDir()
    const log = join(home, 'rtest.log')
    const run = `${Date.now()}-6-rtest`
    const r = sshRequest({ run, history: true, transport: 'rtest', rtest: fakeRtest() })
    let err = ''
    const res = await withSystemPath(sys, () =>
      withEnv({ FAKE_HOME: home, FAKE_SSH_RC: rc, FAKE_RTEST_LOG: log, FAKE_RTEST_EXIT: '0' }, () => rtestTransport().run({ ...r, onStderr: (b: Buffer) => (err += b.toString()) })),
    )
    expect(err).not.toContain('not ready')
    expect(res.code, err).toBe(0)
    expect(pushed(home, run)).toBe(r.history!.head)
    expect(readFileSync(log, 'utf8')).toContain('ARGS=-H h')
  })

  it('round 11: a Ctrl-C while the rtest client runs (it syncs and runs the run): the transport reached its launch step; CONTROL: a Ctrl-C during the history push before it: not', async () => {
    const { rtestTransport } = await import('../src/remote/transports.js')
    const { sys, rc } = sessionTools()
    const once = async (hold: 'client' | 'push') => {
      const home = tempDir()
      const at = join(tempDir(), 'at')
      const front = join(tempDir(), 'push-ssh')
      writeFileSync(front, `#!/bin/bash\ncase "$*" in *receive-pack*) : > '${at}'; sleep 20 ;; esac\nexec '${FAKE_SSH}' "$@"\n`)
      chmodSync(front, 0o755)
      const ctl = new AbortController()
      const r = sshRequest({ run: `${Date.now()}-11-${hold}`, history: true, transport: 'rtest', rtest: fakeRtest() })
      if (hold === 'push') r.target.ssh = [front]
      const watch = setInterval(() => existsSync(at) && ctl.abort(), 20)
      try {
        return await withSystemPath(sys, () =>
          withEnv({ FAKE_HOME: home, FAKE_SSH_RC: rc, FAKE_RTEST_LOG: join(home, 'rtest.log'), FAKE_RTEST_EXIT: '0', ...(hold === 'client' ? { FAKE_RTEST_HOLD: at } : {}) }, () => rtestTransport().run({ ...r, signal: ctl.signal })),
        )
      } finally {
        clearInterval(watch)
      }
    }
    const client = await once('client')
    expect(client.launched, `code ${client.code}`).toBe(true)
    const push = await once('push')
    expect(push.code).toBe(130)
    expect(push.launched).not.toBe(true)
  }, 60_000)

  it('round 7, P3(b): a plain ssh target whose session PATH names the folder with git and rsync by a relative path (from the login folder): the setup, the push, the sync and the run work', async () => {
    const { sshTransport } = await import('../src/remote/transports.js')
    const { sys } = sessionTools()
    const home = tempDir()
    mkdirSync(join(home, 'tools'))
    for (const n of ['git', 'rsync']) symlinkSync(execFileSync('/bin/sh', ['-c', `command -v ${n}`], { encoding: 'utf8' }).trim(), join(home, 'tools', n))
    const rc = join(tempDir(), 'rc')
    writeFileSync(rc, `export PATH=${JSON.stringify(`tools:${sys}`)}\n`)
    const run = `${Date.now()}-7-relative`
    const r = sshRequest({ run, history: true })
    let err = ''
    const res = await withSystemPath(sys, () => withEnv({ FAKE_HOME: home, FAKE_SSH_RC: rc }, () => sshTransport().run({ ...r, onStderr: (b: Buffer) => (err += b.toString()) })))
    expect(err).not.toContain('not ready')
    expect(res.code, err).toBe(0)
    expect(pushed(home, run)).toBe(r.history!.head)
  })

  it('round 7, P2-4: a target with a wrap line whose runs folder (dir) has a space: not ready, the line names it, and nothing is sent; CONTROL: a plain path gets past it', async () => {
    const { sshTransport } = await import('../src/remote/transports.js')
    const once = async (dir: string) => {
      const home = tempDir()
      const log = join(home, 'ssh.log')
      let err = ''
      const res = await withEnv({ FAKE_HOME: home, FAKE_SSH_LOG: log }, () => sshTransport().run({ ...sshRequest({ run: `${Date.now()}-7-dir`, wrap: ['sandbox-run'], dir }), onStderr: (b: Buffer) => (err += b.toString()) }))
      return { code: res.code, err, calls: existsSync(log) ? readFileSync(log, 'utf8') : '' }
    }
    const spaced = await once('dv runs')
    expect(spaced.code, spaced.err).toBe(125)
    expect(spaced.err).toContain('target not ready: the runs folder (dir) "dv runs" is not a plain path')
    expect(spaced.calls).not.toContain('rsync --server')
    const plain = await once('dv-runs-2')
    expect(plain.err).not.toContain('is not a plain path')
    expect(plain.calls).toContain('rsync --server')
  })

  it('round 8, P2-4: a target with a wrap line whose dir the set-up, rsync and the launcher could read differently (`~/runs`, `pool=runner`, a `..` part): not ready before the set-up, naming it; CONTROL: `dv-runs` and an absolute path get past it', async () => {
    const { sshTransport } = await import('../src/remote/transports.js')
    const once = async (dir: string | ((home: string) => string)) => {
      const home = tempDir()
      const log = join(home, 'ssh.log')
      let err = ''
      const d = typeof dir === 'string' ? dir : dir(home)
      const res = await withEnv({ FAKE_HOME: home, FAKE_SSH_LOG: log }, () => sshTransport().run({ ...sshRequest({ run: `${Date.now()}-8-dir`, wrap: ['sandbox-run'], dir: d }), onStderr: (b: Buffer) => (err += b.toString()) }))
      return { code: res.code, err, calls: existsSync(log) ? readFileSync(log, 'utf8') : '' }
    }
    for (const d of ['~/runs', 'pool=runner', 'runs/../elsewhere']) {
      const r = await once(d)
      expect(r.code, `${d}: ${r.err}`).toBe(125)
      expect(r.err).toContain(`target not ready: the runs folder (dir) ${JSON.stringify(d)} is not a plain path`)
      expect(r.calls, `${d}: nothing ran on the target`).toBe('')
    }
    for (const d of ['dv-runs', (home: string) => join(home, 'abs-runs')]) {
      const r = await once(d)
      expect(r.err).not.toContain('is not a plain path')
      expect(r.calls).toContain('rsync --server')
    }
  })

  it("CONTROL: a target with a wrap line on the same host is not ready, and the line names git and rsync as not in the system's folders", async () => {
    const { sshTransport } = await import('../src/remote/transports.js')
    const { sys, rc } = sessionTools()
    const home = tempDir()
    const log = join(home, 'ssh.log')
    const run = `${Date.now()}-6-wrap`
    const r = sshRequest({ run, history: true, wrap: ['sandbox-run'] })
    let err = ''
    const res = await withSystemPath(sys, () => withEnv({ FAKE_HOME: home, FAKE_SSH_RC: rc, FAKE_SSH_LOG: log }, () => sshTransport().run({ ...r, onStderr: (b: Buffer) => (err += b.toString()) })))
    expect(res.code, err).toBe(125)
    expect(err).toMatch(/target not ready: .*git, rsync: not in the system's folders/)
    // it stops at the setup: nothing is pushed or sent
    expect(pushed(home, run)).toBe('')
    expect(readFileSync(log, 'utf8')).not.toContain('rsync --server')
  })
})

/** Run `fn` with the ssh construction's system PATH set to `path` (a shim folder first). */
async function withSystemPath<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const old = sshSeams.systemPath
  sshSeams.systemPath = path
  try {
    return await fn()
  } finally {
    sshSeams.systemPath = old
  }
}
