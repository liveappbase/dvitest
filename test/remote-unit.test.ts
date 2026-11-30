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
// - cell 4, EXIT RULES (the result half): a missing report, a garbled one, one from another vitest
//   version, a missing exit code -> not usable, naming what is missing; CONTROL: an intact one is.
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { checkRemoteOptions, targetEnv } from '../src/remote/config.js'
import { cacheDir, park, parkedUntil } from '../src/remote/health.js'
import { readResult } from '../src/remote/result.js'
import { chooseRoute, type RouteDeps, type RunShape } from '../src/remote/route.js'
import { remoteRun, type RemoteDeps, type RemoteInput } from '../src/remote/run.js'
import { sendCheck } from '../src/remote/sendcheck.js'
import type { RemoteOptions, Target, Transport, TransportRun } from '../src/remote/types.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'
import { tarOf } from './support/tar.js'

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

  it('a .rtestignore in the tree is reported', () => {
    const dir = gitRepo()
    expect(sendCheck(dir).rtestignore).toBe(false)
    writeFileSync(join(dir, '.rtestignore'), 'x\n')
    expect(sendCheck(dir).rtestignore).toBe(true)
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
    history: null,
    gitDir: () => '/g',
    localVersion: VERSION,
    into,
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
  }
}

const intact = () => tarOf({ 'blob/blob.json': goodBlob(), rc: '0\n', top: '/target/top' })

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
  const read = (files: Record<string, string>) => readResult(tarOf(files), tempDir(), VERSION, '/local/top')

  it('CONTROL: an intact result is used, with its exit code', () => {
    const r = read({ 'blob/blob.json': goodBlob(), rc: '1\n', top: '/target/top' })
    expect(r).toMatchObject({ ok: true, rc: 1 })
  })
  it('no report', () => {
    expect(read({ rc: '0\n', top: '/t' })).toMatchObject({ ok: false, why: expect.stringMatching(/report/) })
  })
  it('nothing at all came back', () => {
    expect(readResult(Buffer.alloc(0), tempDir(), VERSION, '/l')).toMatchObject({ ok: false })
  })
  it('a garbled report', () => {
    expect(read({ 'blob/blob.json': '{"not a blob', rc: '0\n', top: '/t' })).toMatchObject({ ok: false, why: expect.stringMatching(/report/) })
  })
  it('a report from another vitest version', () => {
    expect(read({ 'blob/blob.json': goodBlob('4.0.0'), rc: '0\n', top: '/t' })).toMatchObject({ ok: false, why: expect.stringMatching(/4\.0\.0/) })
  })
  it('no exit code', () => {
    expect(read({ 'blob/blob.json': goodBlob(), top: '/t' })).toMatchObject({ ok: false, why: expect.stringMatching(/exit code/) })
  })
  it("the target's root is rewritten to the local root in the report", () => {
    const r = read({ 'blob/blob.json': JSON.stringify([['1', '2'], VERSION, '/target/top/tests/a.test.mjs']), rc: '0\n', top: '/target/top' })
    if (!r.ok) throw new Error(r.why)
    expect(readFileSync(join(r.blobDir, 'blob.json'), 'utf8')).toContain('/local/top/tests/a.test.mjs')
    expect(readFileSync(join(r.blobDir, 'blob.json'), 'utf8')).not.toContain('/target/top')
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
  it('a ref name or sha that cannot be passed on is refused, not quoted into the script', async () => {
    const { targetScript } = await import('../src/remote/script.js')
    const parts = { run: 'r', up: '.', requires: {}, install: undefined, env: [] as [string, string][], localTop: '/t', command: ['node', 'v'] }
    const sha = 'a'.repeat(40)
    expect(() => targetScript({ ...parts, history: { gitDir: '/g', branch: 'x;rm -rf /', head: sha, base: null } })).toThrow(/ref/)
    expect(() => targetScript({ ...parts, history: { gitDir: '/g', branch: 'main', head: 'HEAD; true', base: null } })).toThrow(/ref/)
    // CONTROL
    expect(targetScript({ ...parts, history: { gitDir: '/g', branch: 'feat/x', head: sha, base: { name: 'main', sha } } })).toContain('refs/heads/feat/x')
  })
  it('the env values are quoted: a value cannot run a command', async () => {
    const { targetScript } = await import('../src/remote/script.js')
    const s = targetScript({ run: 'r', up: '.', history: null, requires: {}, install: undefined, env: [['TZ', '$(touch /tmp/pwned)']], localTop: '/t', command: ['node', 'v'] })
    expect(s).toContain(`export TZ='$(touch /tmp/pwned)'`)
  })
})
