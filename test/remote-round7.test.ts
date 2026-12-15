// Pins REVIEW ROUND 7 of remote runs. Real vitest runs of the basic fixture sent to the fake target
// (test/support/local-transport.mjs), and transport cells with the fake ssh and rtest clients
// (test/support/fake-tools.ts). Each failure cell has its control.
// - A, THE SAME FILES: the test files the target ran (its blob report, paths rewritten) must be the
//   files vitest resolved here, after the filters and after --shard; any file missing or extra makes
//   the run RED, and one line names the target and the files. An include that reads a variable the
//   target does not get (not listed in `env`) is RED, naming the file; CONTROL: the variable listed
//   goes, with the local verdict. A link git ignores in an include folder, to a tracked test file
//   outside it, stays here naming the link (check (c) compares the path as vitest globbed it, not
//   its target); CONTROL: the link tracked goes, and is RED there as here. Files with no test, only
//   skipped tests, or a top-level throw are in the target's set (no mismatch); a --shard run picks
//   the same files on both sides.
// - B, NOTHING OF THIS ENVIRONMENT TRAVELS BUT THE LISTED: every child a transport starts (ssh, the
//   history push, rsync, rtest) is started with a FIXED list of variables, so the stock ssh client
//   config (`SendEnv LANG LC_*`) has nothing to send: an unlisted LC_ variable holding a token, an
//   unlisted plain one and LANG are absent from every child. CONTROL: SSH_AUTH_SOCK is there.
// - C, THE TARGET'S VITEST SEES THIS MACHINE'S CI SETTINGS: a CI provider's variable in the target's
//   own environment (BUILDKITE) with CI unset here: a `.only` file runs as here, and the variable is
//   not set there; CONTROL: CI=1 here makes the `.only` RED on both sides. The resolved allowOnly and
//   snapshot update mode travel on the target's command line and environment, so a config or a
//   target variable cannot change them. The provider list is std-env's own (a census).
// - D, THE PARENT'S GIT_* VARIABLES DO NOT CHANGE WHAT THE USER'S GIT SHOWS: GIT_ATTR_SOURCE or
//   attr.tree (from GIT_CONFIG_PARAMETERS or .git/config) naming an empty tree cannot hide a filter
//   attribute: the run stays here; CONTROL: no such variable, the same; a tree with no filter goes
//   with them set. A run started from a git pre-push hook (git sets GIT_DIR there) goes, with the
//   local verdict.
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import * as config from '../src/remote/config.js'
import { fileSetProblem } from '../src/remote/result.js'
import { targetReceivePack } from '../src/remote/transports.js'
import type { TransportRun } from '../src/remote/types.js'
import { fakeRtest, fakeSsh, withFakeEnv } from './support/fake-tools.js'
import { cleanupFixtures, fixtureEnv, normalize, REPO, runArgs, tempDir } from './support/fixture.js'
import { freshRemote, git, remoteEnv, runRemote, transportCalls } from './support/remote.js'

afterAll(cleanupFixtures)

const id = () => Math.random().toString(16).slice(2, 10)
// shaped like a real token, made at run time so no token-shaped string is in this file
const TOKEN = () => ['gh', 'p_', `Lc9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1Qq0${id().slice(0, 6)}`].join('')
const MISMATCH = /the target ran other test files than here/
/** The run went to t1 and started there: its result is the target's (a run that moved back here
 *  after the target failed to start it also called the transport). */
const wentAway = (r: { calls: string[]; output: string }) => {
  expect(r.calls).toEqual(['probe t1', 'run t1'])
  expect(r.output).toMatch(/dvitest: started \S+/)
  expect(r.output).not.toMatch(/this run stays here/)
}
const commit = (dir: string, msg: string) => {
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', msg)
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
}
const editConfig = (dir: string, test: string) => {
  const cfg = join(dir, 'vitest.config.mjs')
  writeFileSync(cfg, readFileSync(cfg, 'utf8').replace('test: { ...base }', `test: { ...base, ${test} }`))
}
const testFile = (dir: string, rel: string, body: string) => {
  mkdirSync(join(dir, rel, '..'), { recursive: true })
  writeFileSync(join(dir, rel), `import { it, expect } from 'vitest'\n${body}\n`)
}

describe('round 7, A: the verdict covers the same files here and there', () => {
  const slow = (opts: Record<string, unknown> = {}) => {
    const dir = freshRemote({ opts })
    editConfig(dir, "include: process.env.WITH_SLOW ? [...base.include, 'slow/**/*.test.mjs'] : base.include")
    testFile(dir, 'slow/red.test.mjs', `it('red only with WITH_SLOW', () => { expect(1).toBe(2) })`)
    commit(dir, 'slow files')
    return dir
  }

  it('an include that reads a variable not listed in env: the run is RED, and the line names the target and the file it did not run', async () => {
    const dir = slow()
    const here = await runRemote(dir, { args: ['b.test', 'red.test'], env: { WITH_SLOW: '1', DVITEST_LOCAL: '1' } })
    const away = await runRemote(dir, { args: ['b.test', 'red.test'], env: { WITH_SLOW: '1' } })
    expect(here.code).toBe(1)
    wentAway(away)
    expect(away.code).toBe(1)
    expect(away.output).toMatch(MISMATCH)
    expect(away.output).toMatch(/target "t1": .*here only: slow\/red\.test\.mjs.*the run is RED/)
    // what to do
    expect(away.output).toMatch(/list the variable in env, or run here with DVITEST_LOCAL=1/)
  })

  it('CONTROL: the variable listed in env: the run goes, the same files run, the same verdict as here', async () => {
    const dir = slow({ env: ['WITH_SLOW'] })
    const here = await runRemote(dir, { args: ['b.test', 'red.test'], env: { WITH_SLOW: '1', DVITEST_LOCAL: '1' } })
    const away = await runRemote(dir, { args: ['b.test', 'red.test'], env: { WITH_SLOW: '1' } })
    wentAway(away)
    expect(away.output).not.toMatch(MISMATCH)
    expect(away.code).toBe(here.code)
    expect(away.json).toEqual(here.json)
  })

  const linked = (ignored: boolean) => {
    const dir = freshRemote()
    testFile(dir, 'shared/x.test.mjs', `it('red through the link', () => { expect('here').toBe('there') })`)
    if (ignored) writeFileSync(join(dir, '.gitignore'), `${readFileSync(join(dir, '.gitignore'), 'utf8')}*.local.test.mjs\n`)
    symlinkSync('../shared/x.test.mjs', join(dir, 'tests', 'x.local.test.mjs'))
    commit(dir, 'shared')
    return dir
  }

  it('a link git ignores, in an include folder, to a tracked test file outside it: the run stays here, and the line names the link', async () => {
    const dir = linked(true)
    const here = await runRemote(dir, { args: ['b.test', 'x.local'], env: { DVITEST_LOCAL: '1' } })
    const away = await runRemote(dir, { args: ['b.test', 'x.local'] })
    expect(here.code).toBe(1)
    expect(away.calls).toEqual([])
    expect(away.output).toMatch(/this run stays here — a test file is not sent.*tests\/x\.local\.test\.mjs/)
    expect(away.code).toBe(1)
  })

  it('CONTROL: the link tracked: the run goes, and is RED there as here', async () => {
    const dir = linked(false)
    const here = await runRemote(dir, { args: ['b.test', 'x.local'], env: { DVITEST_LOCAL: '1' } })
    const away = await runRemote(dir, { args: ['b.test', 'x.local'] })
    wentAway(away)
    expect(away.output).not.toMatch(MISMATCH)
    expect(here.code).toBe(1)
    expect(away.code).toBe(1)
  })

  it('CONTROL: files with no test, only skipped tests, or a top-level throw are in the target set: no mismatch, the same verdict', async () => {
    const dir = freshRemote()
    writeFileSync(join(dir, 'tests', 'none.test.mjs'), '// no test here\n')
    testFile(dir, 'tests/skipped.test.mjs', `it.skip('skipped', () => {})`)
    writeFileSync(join(dir, 'tests', 'throws.test.mjs'), `throw new Error('at import')\n`)
    commit(dir, 'odd files')
    const args = ['b.test', 'none.test', 'skipped.test', 'throws.test']
    const here = await runRemote(dir, { args, env: { DVITEST_LOCAL: '1' } })
    const away = await runRemote(dir, { args })
    wentAway(away)
    expect(away.output).not.toMatch(MISMATCH)
    expect(here.code).toBe(1)
    expect(away.code).toBe(here.code)
    expect((here.raw as { testResults: unknown[] }).testResults).toHaveLength(4)
  })

  it('CONTROL: a --shard run: both sides pick the same files (fewer than all), no mismatch, the same report', async () => {
    const dir = freshRemote()
    const here = await runRemote(dir, { args: ['--shard=1/2'], env: { DVITEST_LOCAL: '1' } })
    const away = await runRemote(dir, { args: ['--shard=1/2'] })
    wentAway(away)
    expect(away.output).not.toMatch(MISMATCH)
    const n = (here.raw as { testResults: unknown[] }).testResults.length
    expect(n).toBeGreaterThan(0)
    expect(n).toBeLessThan(3)
    expect(away.code).toBe(here.code)
    expect(away.json).toEqual(here.json)
  })
})

describe('round 7, A: the line of a file-set mismatch', () => {
  it('names up to three files each way, with the project when there is one; CONTROL: the same set in another order is no mismatch', () => {
    const top = tempDir()
    const f = (rel: string, project = '') => ({ project, file: join(top, rel) })
    const here = ['a', 'b', 'c', 'd', 'e', 'same'].map((n) => f(`t/${n}.test.ts`))
    const there = [f('t/same.test.ts'), f('t/x.test.ts', 'web')]
    expect(fileSetProblem(top, here, there)).toMatch(/^the target ran other test files than here \(here only: t\/a\.test\.ts, t\/b\.test\.ts, t\/c\.test\.ts and 2 more; there only: t\/x\.test\.ts \(project web\)\)\./)
    expect(fileSetProblem(top, here, [...here].reverse())).toBeNull()
    // the same path in another project is another file
    expect(fileSetProblem(top, [f('t/a.test.ts', 'p1')], [f('t/a.test.ts', 'p2')])).toMatch(/here only: t\/a\.test\.ts \(project p1\); there only: t\/a\.test\.ts \(project p2\)/)
  })
})

describe('round 7, B: every child a transport starts gets a fixed environment', () => {
  const names = (log: string) =>
    readFileSync(log, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const [who, ...rest] = l.split(' ')
        return { who: who!, names: rest.filter(Boolean) }
      })
  const parent = () => ({ LC_C4_UNLISTED: TOKEN(), C4_UNLISTED: 'u', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', SSH_AUTH_SOCK: '/nowhere/agent.sock' })
  const check = (calls: { who: string; names: string[] }[]) => {
    // only the names that must not be there are compared: a failure never lists this environment
    for (const c of calls) {
      expect(c.names.filter((n) => n === 'C4_UNLISTED' || n === 'LANG' || n.startsWith('LC_')), c.who).toEqual([])
      // CONTROL: the agent socket goes
      expect(c.names.includes('SSH_AUTH_SOCK'), c.who).toBe(true)
    }
  }
  const request = (o: { transport: 'ssh' | 'rtest'; ssh: string; rtest?: string }): TransportRun => {
    const top = tempDir()
    git(top, 'init', '-q')
    writeFileSync(join(top, 'notes.txt'), 'n\n')
    git(top, 'add', '.')
    git(top, 'commit', '-qm', 'h')
    return {
      target: { name: 'box', transport: o.transport, host: 'h', ssh: [o.ssh], rtest: o.rtest },
      run: `${Date.now()}-1-${id()}`,
      top,
      cwd: top,
      script: 'true',
      history: { head: git(top, 'rev-parse', 'HEAD').trim(), base: null, repo: join(top, '.git') },
      gitDir: '.dvitest/git/k.git',
      signal: new AbortController().signal,
      onStderr: () => {},
      answerMs: 30_000,
      send: { dir: stageOf(top), files: ['notes.txt'] },
    } as TransportRun
  }
  /** The staged copy of `top`'s one file, in a folder of its own (as the start stages it). */
  const stageOf = (top: string) => {
    const stage = join(tempDir(), 'repo')
    mkdirSync(stage)
    writeFileSync(join(stage, 'notes.txt'), readFileSync(join(top, 'notes.txt')))
    return stage
  }

  it('the ssh transport: the probe, the history push, rsync and the run', async () => {
    const { sshTransport } = await import('../src/remote/transports.js')
    const home = tempDir()
    const log = join(home, 'names.log')
    const ssh = fakeSsh()
    await withFakeEnv({ FAKE_HOME: home, FAKE_ENV_NAMES: log, FAKE_SSH_LOG: join(home, 'ssh.log'), ...parent() }, async () => {
      const r = request({ transport: 'ssh', ssh })
      await sshTransport().probe(r.target, { answerMs: 30_000, signal: new AbortController().signal })
      expect((await sshTransport().run(r)).code).toBe(0)
    })
    const calls = names(log)
    // the probe, the history (two calls), the tree and the run
    expect(calls.length).toBeGreaterThanOrEqual(5)
    expect(readFileSync(join(home, 'ssh.log'), 'utf8')).toContain(targetReceivePack(false))
    expect(readFileSync(join(home, 'ssh.log'), 'utf8')).toContain('rsync')
    check(calls)
  })

  it('the rtest transport: its own history push, and the rtest client', async () => {
    const { rtestTransport } = await import('../src/remote/transports.js')
    const home = tempDir()
    const log = join(home, 'names.log')
    const ssh = fakeSsh()
    const rtest = fakeRtest()
    await withFakeEnv({ FAKE_HOME: home, FAKE_ENV_NAMES: log, FAKE_RTEST_LOG: join(home, 'rtest.log'), ...parent() }, async () => {
      await rtestTransport().run(request({ transport: 'rtest', ssh, rtest }))
    })
    const calls = names(log)
    expect(calls.some((c) => c.who === 'fake-rtest')).toBe(true)
    expect(calls.some((c) => c.who === 'fake-ssh')).toBe(true)
    check(calls)
  })
})

describe('round 7, C: the target vitest sees the CI settings of this machine', () => {
  const PROVIDERS: readonly string[] = (config as { CI_PROVIDER_VARS?: readonly string[] }).CI_PROVIDER_VARS ?? ['GITHUB_ACTIONS', 'BUILDKITE']
  /** No CI here: neither CI nor any CI provider variable this machine may have (a CI runner). */
  const noCI = (): Record<string, undefined> => Object.fromEntries(['CI', ...PROVIDERS].map((n) => [n, undefined]))

  const onlyDir = () => {
    const dir = freshRemote()
    testFile(dir, 'tests/only.test.mjs', `it.only('focused', () => { expect(1).toBe(1) })\nit('other', () => { throw new Error('the other test ran') })`)
    testFile(dir, 'tests/provider.test.mjs', `it('sees no CI provider', () => { expect(process.env.BUILDKITE).toBeUndefined() })`)
    commit(dir, 'only')
    return dir
  }

  it("a CI provider's variable in the target's own environment (BUILDKITE), CI unset here: the .only file runs as here, and the variable is not set there", async () => {
    const dir = onlyDir()
    const args = ['only.test', 'provider.test']
    const here = await runRemote(dir, { args, env: { ...noCI(), DVITEST_LOCAL: '1' } })
    const away = await runRemote(dir, { args, env: { ...noCI(), DVT_FAKE_ENV: JSON.stringify({ BUILDKITE: 'true' }) } })
    expect(here.code, here.output).toBe(0)
    wentAway(away)
    expect(away.code, away.output).toBe(0)
    expect(away.json).toEqual(here.json)
  })

  it('CONTROL: CI=1 here: the .only is RED on both sides', async () => {
    const dir = onlyDir()
    const here = await runRemote(dir, { args: ['only.test'], env: { ...noCI(), CI: '1', DVITEST_LOCAL: '1' } })
    const away = await runRemote(dir, { args: ['only.test'], env: { ...noCI(), CI: '1', DVT_FAKE_ENV: JSON.stringify({ BUILDKITE: 'true' }) } })
    wentAway(away)
    expect(here.code).toBe(1)
    expect(away.code).toBe(1)
    expect(away.output).toMatch(/Unexpected \.only modifier/)
  })

  it("the resolved allowOnly goes on the target's command line: a config that reads a variable only the target has cannot change it", async () => {
    const dir = onlyDir()
    editConfig(dir, 'allowOnly: !process.env.DVT_NO_ONLY')
    commit(dir, 'allowOnly from a variable')
    const here = await runRemote(dir, { args: ['only.test'], env: { ...noCI(), DVITEST_LOCAL: '1' } })
    const away = await runRemote(dir, { args: ['only.test'], env: { ...noCI(), DVT_FAKE_ENV: JSON.stringify({ DVT_NO_ONLY: '1' }) } })
    expect(here.code, here.output).toBe(0)
    wentAway(away)
    expect(away.code, away.output).toBe(0)
  })

  it("the resolved snapshot update mode goes to the target: its own UPDATE_SNAPSHOT=none does not fail a new snapshot that passes here", async () => {
    const dir = freshRemote()
    testFile(dir, 'tests/snap.test.mjs', `it('matches', () => { expect({ a: 1 }).toMatchSnapshot() })`)
    commit(dir, 'snapshot')
    // the remote run first: the local run writes the snapshot into the tree
    const away = await runRemote(dir, { args: ['snap.test'], env: { ...noCI(), DVT_FAKE_ENV: JSON.stringify({ UPDATE_SNAPSHOT: 'none' }) } })
    const here = await runRemote(dir, { args: ['snap.test'], env: { ...noCI(), DVITEST_LOCAL: '1' } })
    expect(here.code, here.output).toBe(0)
    wentAway(away)
    expect(away.code, away.output).toBe(0)
  })

  it('--allowOnly given here (CI=1): the target gets it once, and runs the .only file as here', async () => {
    const dir = onlyDir()
    const here = await runRemote(dir, { args: ['only.test', '--allowOnly'], env: { ...noCI(), CI: '1', DVITEST_LOCAL: '1' } })
    const away = await runRemote(dir, { args: ['only.test', '--allowOnly'], env: { ...noCI(), CI: '1' } })
    expect(here.code, here.output).toBe(0)
    wentAway(away)
    expect(away.code, away.output).toBe(0)
  })

  it('the script: the provider variables not set here are unset, the update mode is exported after the allowlist, allowOnly is on the command line; the user allowOnly words are not passed on', async () => {
    const { targetCommand, targetScript } = await import('../src/remote/script.js')
    expect(targetCommand(['/n/node', '/p/vitest.mjs', 'run', '--allowOnly', '--no-allowOnly', '--allow-only', '--allowOnly=false', 'tests/a'])).toEqual(['/p/vitest.mjs', 'run', 'tests/a'])
    const s = targetScript({ run: 'r', up: '.', history: null, requires: {}, install: undefined, env: [['UPDATE_SNAPSHOT', 'none']], localTop: '/t', command: ['node', 'v'], ci: { allowOnly: false, updateSnapshot: 'new', unset: ['BUILDKITE', 'JENKINS_URL'] } })
    expect(s).toContain('unset BUILDKITE JENKINS_URL')
    expect(s.indexOf('export UPDATE_SNAPSHOT=new')).toBeGreaterThan(s.indexOf('export UPDATE_SNAPSHOT=none'))
    expect(s).toMatch(/^node v --no-allowOnly --reporter=default /m)
    expect(targetScript({ run: 'r', up: '.', history: null, requires: {}, install: undefined, env: [], localTop: '/t', command: ['node', 'v'], ci: { allowOnly: true } })).toMatch(/^node v --allowOnly --reporter=default /m)
  })

  it('targetEnv: a CI provider variable not set here is not passed, also when the target sets it; one set here and listed is', () => {
    const t = { name: 'box', transport: 'ssh' as const, host: 'h', env: { BUILDKITE: 'true', JENKINS_URL: 'http://ci' } }
    expect(config.targetEnv({ env: [] }, t, {})).toEqual([])
    expect(config.targetEnv({ env: ['JENKINS_URL'] }, { ...t, env: {} }, { JENKINS_URL: 'http://here' })).toEqual([['JENKINS_URL', 'http://here']])
  })

  it("the provider list is std-env's own (a census of the installed std-env)", () => {
    const text = readFileSync(join(REPO, 'node_modules', 'std-env', 'dist', 'index.mjs'), 'utf8')
    const table = /\[\["APPVEYOR"\].*?\]\];/s.exec(text)?.[0]
    expect(table, 'the provider table of std-env').toBeDefined()
    const names = new Set([...table!.matchAll(/\["([A-Za-z0-9_-]+)"(?:,"([A-Za-z0-9_]+)")?/g)].map((m) => m[2] ?? m[1]!))
    expect(names.size).toBeGreaterThan(40)
    expect([...PROVIDERS].sort()).toEqual([...names].sort())
  })
})

describe('round 7, D: the parent GIT_* variables do not change what the user git shows', () => {
  const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
  const attrDir = (filter = true) => {
    const dir = freshRemote()
    mkdirSync(join(dir, 'conf'))
    if (filter) writeFileSync(join(dir, 'conf', '.gitattributes'), 'plain.txt filter=crypt\n')
    writeFileSync(join(dir, 'conf', 'plain.txt'), 'plain words\n')
    commit(dir, 'attrs')
    return dir
  }

  it('CONTROL: a subfolder .gitattributes filter keeps the run here', async () => {
    const r = await runRemote(attrDir(), { args: ['b.test'] })
    expect(r.calls).toEqual([])
    expect(r.output).toMatch(/filter attribute.*conf\/plain\.txt \(filter=crypt\)/)
  })

  const hidden: [string, Record<string, string>][] = [
    ['GIT_ATTR_SOURCE=<the empty tree>', { GIT_ATTR_SOURCE: EMPTY_TREE }],
    ['attr.tree=<the empty tree> in GIT_CONFIG_PARAMETERS (an outer `git -c`)', { GIT_CONFIG_PARAMETERS: `'attr.tree'='${EMPTY_TREE}'` }],
  ]
  for (const [what, env] of hidden) {
    it(`${what}: the filter attribute is still seen, and the run stays here`, async () => {
      const r = await runRemote(attrDir(), { args: ['b.test'], env })
      expect(r.calls).toEqual([])
      expect(r.output).toMatch(/filter attribute.*conf\/plain\.txt \(filter=crypt\)/)
    })
  }

  it('attr.tree=<the empty tree> in .git/config: the filter attribute is still seen, and the run stays here', async () => {
    const dir = attrDir()
    git(dir, 'config', 'attr.tree', EMPTY_TREE)
    const r = await runRemote(dir, { args: ['b.test'] })
    expect(r.calls).toEqual([])
    expect(r.output).toMatch(/filter attribute.*conf\/plain\.txt \(filter=crypt\)/)
  })

  it('CONTROL: a tree with no filter attribute goes with those variables set', async () => {
    const r = await runRemote(attrDir(false), { args: ['b.test'], env: { GIT_ATTR_SOURCE: EMPTY_TREE, GIT_CONFIG_PARAMETERS: `'attr.tree'='${EMPTY_TREE}'` } })
    wentAway(r)
    expect(r.code, r.output).toBe(0)
  })

  it('a run started from a git pre-push hook (git sets GIT_DIR there): it goes, with the verdict it has here', async () => {
    const dir = freshRemote()
    const bare = join(tempDir(), 'origin.git')
    git(tempDir(), 'init', '-q', '--bare', bare)
    git(dir, 'remote', 'add', 'origin', bare)
    const here = await runRemote(dir, { env: { DVITEST_LOCAL: '1' } })
    expect(here.code).toBe(1)
    const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
    const hook = join(dir, '.git', 'hooks', 'pre-push')
    writeFileSync(
      hook,
      ['#!/bin/sh', `printf '%s\\n' "\${GIT_DIR:-}" > ${q(join(dir, 'out.hookgitdir'))}`, `${[process.execPath, ...runArgs(dir, 'vitest', [])].map(q).join(' ')} > ${q(join(dir, 'out.hook.log'))} 2>&1`, `echo $? > ${q(join(dir, 'out.hookrc'))}`, 'exit 0', ''].join('\n'),
    )
    chmodSync(hook, 0o755)
    // `--git-dir` makes git set GIT_DIR (relative) for the hook
    execFileSync('git', ['--git-dir=.git', 'push', '-q', 'origin', 'HEAD:main'], { cwd: dir, env: fixtureEnv(dir, remoteEnv(dir)), stdio: 'ignore' })
    expect(readFileSync(join(dir, 'out.hookgitdir'), 'utf8').trim()).toBe('.git')
    expect(existsSync(join(dir, 'out.hookrc'))).toBe(true)
    const output = readFileSync(join(dir, 'out.hook.log'), 'utf8')
    wentAway({ calls: transportCalls(dir), output })
    expect(readFileSync(join(dir, 'out.hookrc'), 'utf8').trim()).toBe('1')
    expect(normalize(JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8')), dir)).toEqual(here.json)
  })
})
