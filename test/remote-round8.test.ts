// Pins REVIEW ROUND 8 of remote runs. Real vitest runs of the basic fixture sent to the fake target
// (test/support/local-transport.mjs), and unit cells. Each failure cell has its control.
// - A, A PROJECT'S OWN allowOnly: the resolved allowOnly travels on the target's command line, and
//   there it replaces every project's own value. So it is passed only when every project resolved
//   the root's value here; a project with its own value keeps the run here, with one line.
//   CONTROL: a project with no value of its own goes, green on both sides.
// - B, A LINK ON THE WAY TO A TEST FILE: every link on a test file's path (the file itself, or a
//   folder) must be sent and keep to the link rule (shape.ts; round 10 pins each rule), and the
//   file it reaches must be sent too. A tracked link (relative or absolute) to a file outside the tree, and an
//   ignored link to a folder of tracked tests, stay here, naming the file or the link, with no
//   transport call. CONTROLS: a tracked link to a tracked file goes with the local verdict; a
//   tracked link to a folder of tracked tests goes.
// - C, THE USER'S GIT FINDS THE SAME REPOSITORY: GIT_CEILING_DIRECTORIES (and
//   GIT_DISCOVERY_ACROSS_FILESYSTEM) are the user's, and are kept: with the ceiling at an outer
//   repository the run stays here; CONTROL: without it, it goes.
// - D, THE USER'S CONFIG FILES: GIT_CONFIG_GLOBAL names the user's config, and is kept: one whose
//   core.excludesFile ignores a test file keeps the run here, naming it; CONTROL: without it, it
//   goes. Config set in the ENVIRONMENT (GIT_CONFIG_PARAMETERS, GIT_CONFIG_COUNT/KEY/VALUE: an outer
//   `git -c`) does not reach a call in the user's repository: the same exclude set that way goes.
// - E, NO FORWARDING: every ssh line says ForwardAgent=no and ClearAllForwardings=yes before the
//   user's words, so a config file that forwards the agent loses.
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { sentLinks, specPath } from '../src/remote/shape.js'
import { sshLine } from '../src/remote/transports.js'
import { fakeSsh, withFakeEnv } from './support/fake-tools.js'
import { cleanupFixtures, freshFixture, tempDir } from './support/fixture.js'
import { freshRemote, git, GITIGNORE, outsideRoot, runRemote, writeRemoteConfig } from './support/remote.js'

afterAll(cleanupFixtures)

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
const NO_CI = { CI: undefined, GITHUB_ACTIONS: undefined, BUILDKITE: undefined }

describe("round 8, A: a project's own allowOnly", () => {
  const onlyDir = (project: string) => {
    const dir = freshRemote()
    editConfig(dir, `projects: [{ extends: true, test: { name: 'p'${project} } }]`)
    testFile(dir, 'tests/only.test.mjs', `it.only('passes', () => {})\nit('fails', () => { expect(1).toBe(2) })`)
    commit(dir, 'only')
    return dir
  }

  it('a project that sets allowOnly: false, no CI: the run stays here, with a line, and is RED as here', async () => {
    const dir = onlyDir(', allowOnly: false')
    const here = await runRemote(dir, { args: ['only.test'], env: { ...NO_CI, DVITEST_LOCAL: '1' } })
    const away = await runRemote(dir, { args: ['only.test'], env: NO_CI })
    expect(here.code, here.output).toBe(1)
    expect(here.output).toMatch(/Unexpected \.only modifier/)
    expect(away.calls).toEqual([])
    expect(away.output).toMatch(/this run stays here — a project sets its own allowOnly \(p\)/)
    expect(away.code).toBe(1)
  })

  it('CONTROL: a project with no allowOnly of its own: the run goes, green on both sides', async () => {
    const dir = onlyDir('')
    const here = await runRemote(dir, { args: ['only.test'], env: { ...NO_CI, DVITEST_LOCAL: '1' } })
    const away = await runRemote(dir, { args: ['only.test'], env: NO_CI })
    expect(here.code, here.output).toBe(0)
    wentAway(away)
    expect(away.code, away.output).toBe(0)
  })
})

describe('round 8, B: every link on the way to a test file is sent, and stays in the tree', () => {
  const RED = `it('red', () => { expect('here').toBe('fixed') })`

  it('a tracked RELATIVE link to a test file outside the tree (the target has a green file at that place): the run stays here, naming the file', async () => {
    const dir = freshRemote({}, outsideRoot())
    const name = `shared-${Math.random().toString(16).slice(2, 8)}`
    testFile(join(dirname(dir), name), 'x.test.mjs', RED)
    // the target's tree is in <dir>/target-root/run-<id>/<name>: a sibling of it holds a green copy
    testFile(join(dir, 'target-beside', name), 'x.test.mjs', `it('green', () => {})`)
    symlinkSync(`../../${name}/x.test.mjs`, join(dir, 'tests', 'ext.test.mjs'))
    commit(dir, 'outside link')
    const here = await runRemote(dir, { args: ['b.test', 'ext.test'], env: { DVITEST_LOCAL: '1' } })
    const away = await runRemote(dir, { args: ['b.test', 'ext.test'] })
    expect(here.code).toBe(1)
    expect(away.calls).toEqual([])
    expect(away.output).toMatch(/this run stays here — a test file is reached through a link .*tests\/ext\.test\.mjs/)
    expect(away.code).toBe(1)
  })

  it('a tracked ABSOLUTE link to a test file outside the tree: the run stays here, naming the file', async () => {
    const dir = freshRemote()
    const out = tempDir()
    testFile(out, 'x.test.mjs', RED)
    symlinkSync(join(out, 'x.test.mjs'), join(dir, 'tests', 'ext.test.mjs'))
    commit(dir, 'absolute link')
    const away = await runRemote(dir, { args: ['b.test', 'ext.test'] })
    expect(away.calls).toEqual([])
    expect(away.output).toMatch(/this run stays here — a test file is reached through a link .*tests\/ext\.test\.mjs/)
    expect(away.code).toBe(1)
  })

  it('an ignored link to a FOLDER of tracked test files: the run stays here, naming the link', async () => {
    const dir = freshRemote()
    testFile(dir, 'shared/x.test.mjs', RED)
    writeFileSync(join(dir, '.gitignore'), `${GITIGNORE}tests/local\n`)
    symlinkSync('../shared', join(dir, 'tests', 'local'))
    commit(dir, 'ignored folder link')
    const here = await runRemote(dir, { args: ['b.test', 'x.test'], env: { DVITEST_LOCAL: '1' } })
    const away = await runRemote(dir, { args: ['b.test', 'x.test'] })
    expect(here.code).toBe(1)
    expect(away.calls).toEqual([])
    expect(away.output).toMatch(/this run stays here — a test file is not sent.*tests\/local\/x\.test\.mjs \(link tests\/local\)/)
    expect(away.code).toBe(1)
  })

  it('CONTROL: a tracked link to a tracked GREEN test file in the tree: the run goes, green on both sides', async () => {
    const dir = freshRemote()
    testFile(dir, 'shared/g.test.mjs', `it('green', () => {})`)
    symlinkSync('../shared/g.test.mjs', join(dir, 'tests', 'g.test.mjs'))
    commit(dir, 'tracked link')
    const here = await runRemote(dir, { args: ['g.test'], env: { DVITEST_LOCAL: '1' } })
    const away = await runRemote(dir, { args: ['g.test'] })
    expect(here.code, here.output).toBe(0)
    wentAway(away)
    expect(away.code, away.output).toBe(0)
    expect(away.json).toEqual(here.json)
  })

  it('CONTROL: a tracked link to a folder of tracked test files: the run goes, RED there as here', async () => {
    const dir = freshRemote()
    testFile(dir, 'shared/x.test.mjs', RED)
    symlinkSync('../shared', join(dir, 'tests', 'local'))
    commit(dir, 'tracked folder link')
    const here = await runRemote(dir, { args: ['b.test', 'x.test'], env: { DVITEST_LOCAL: '1' } })
    const away = await runRemote(dir, { args: ['b.test', 'x.test'] })
    expect(here.code).toBe(1)
    wentAway(away)
    expect(away.code).toBe(1)
    expect(away.json).toEqual(here.json)
  })
})

describe('round 8, B: specPath reads a path part by part', () => {
  const tree = () => {
    const top = tempDir()
    mkdirSync(join(top, 'shared', 'deep'), { recursive: true })
    writeFileSync(join(top, 'shared', 'deep', 'x.test.mjs'), '')
    mkdirSync(join(top, 'tests'))
    return top
  }
  it('a chain of sent relative links: it stays here since round 10 (the link rule: a link reaches no other link); a link of it not sent: named', () => {
    const top = tree()
    symlinkSync('shared/deep', join(top, 'hop'))
    symlinkSync('../hop', join(top, 'tests', 'local'))
    const sent = new Set(['hop', 'tests/local', 'shared/deep/x.test.mjs'])
    expect(specPath(top, join(top, 'tests', 'local', 'x.test.mjs'), sent, sentLinks(top, [...sent]))).toMatchObject({ kind: 'link', link: 'tests/local', why: 'through another link' })
    // the first link alone, to the folder: in, at the file it reaches
    symlinkSync('../shared/deep', join(top, 'tests', 'direct'))
    const direct = new Set(['tests/direct', 'shared/deep/x.test.mjs'])
    expect(specPath(top, join(top, 'tests', 'direct', 'x.test.mjs'), direct, sentLinks(top, [...direct]))).toEqual({ kind: 'in', rel: 'shared/deep/x.test.mjs', spelled: 'tests/direct/x.test.mjs' })
    // a link on the path that is not sent: named
    const unsent = new Set(['shared/deep/x.test.mjs'])
    expect(specPath(top, join(top, 'tests', 'direct', 'x.test.mjs'), unsent, sentLinks(top, [...unsent]))).toMatchObject({ kind: 'link', link: 'tests/direct', why: 'not sent' })
  })
  it("a sent link whose text climbs out of the tree, also one that comes back in by the top's own name: leaves", () => {
    const top = tree()
    symlinkSync(`../../${top.split('/').pop()}/shared`, join(top, 'tests', 'local'))
    expect(specPath(top, join(top, 'tests', 'local', 'deep', 'x.test.mjs'), new Set(['tests/local', 'shared/deep/x.test.mjs']), new Map([['tests/local', readlinkSync(join(top, 'tests', 'local'))]]))).toMatchObject({ kind: 'link', link: 'tests/local', why: 'leaves the tree' })
  })
  it('a sent ABSOLUTE link into the tree itself: leaves (the target has another top)', () => {
    const top = tree()
    symlinkSync(join(top, 'shared'), join(top, 'tests', 'local'))
    expect(specPath(top, join(top, 'tests', 'local', 'deep', 'x.test.mjs'), new Set(['tests/local', 'shared/deep/x.test.mjs']), new Map([['tests/local', readlinkSync(join(top, 'tests', 'local'))]]))).toMatchObject({ kind: 'link', link: 'tests/local', why: 'absolute' })
  })
  it('CONTROL: no link on the way: in, at its own path; a path under another folder: outside', () => {
    const top = tree()
    expect(specPath(top, join(top, 'shared', 'deep', 'x.test.mjs'), new Set(), new Map())).toEqual({ kind: 'in', rel: 'shared/deep/x.test.mjs', spelled: 'shared/deep/x.test.mjs' })
    expect(specPath(top, join(tempDir(), 'x.test.mjs'), new Set(), new Map())).toEqual({ kind: 'outside' })
  })
})

describe("round 8, C: the user's git finds the repository the user's git finds", () => {
  /** An outer repository with the fixture project in a subfolder of it (no repository of its own). */
  const nested = () => {
    const src = freshFixture()
    writeRemoteConfig(src, {})
    const outer = tempDir()
    const dir = join(outer, 'proj')
    cpSync(src, dir, { recursive: true })
    writeRemoteConfig(dir, {})
    writeFileSync(join(outer, '.gitignore'), GITIGNORE)
    git(outer, 'init', '-q')
    git(outer, 'config', 'maintenance.auto', 'false')
    git(outer, 'symbolic-ref', 'HEAD', 'refs/heads/main')
    commit(outer, 'outer')
    return { outer, dir }
  }

  it('GIT_CEILING_DIRECTORIES at the outer repository: the run stays here (git finds no repository)', async () => {
    const { outer, dir } = nested()
    const r = await runRemote(dir, { args: ['b.test'], env: { GIT_CEILING_DIRECTORIES: outer } })
    expect(r.calls).toEqual([])
    expect(r.output).toMatch(/this run stays here — the folder is not in a git work tree/)
  })

  it('CONTROL: no ceiling: the run goes', async () => {
    const { dir } = nested()
    const r = await runRemote(dir, { args: ['b.test'] })
    wentAway(r)
    expect(r.code, r.output).toBe(0)
  })
})

describe("round 8, D: the user's config files count, config from the environment does not", () => {
  /** A fixture with an untracked failing test file, and a config file that ignores it. */
  const withExcludes = () => {
    const dir = freshRemote()
    testFile(dir, 'tests/x.local.test.mjs', `it('red', () => { expect(1).toBe(2) })`)
    const conf = tempDir()
    writeFileSync(join(conf, 'ignore'), '*.local.test.mjs\n')
    writeFileSync(join(conf, 'gitconfig'), `[core]\n\texcludesFile = ${join(conf, 'ignore')}\n`)
    return { dir, ignore: join(conf, 'ignore'), gitconfig: join(conf, 'gitconfig') }
  }

  it('GIT_CONFIG_GLOBAL names a config whose core.excludesFile ignores a test file: the run stays here, naming it', async () => {
    const { dir, gitconfig } = withExcludes()
    const r = await runRemote(dir, { args: ['b.test', 'x.local'], env: { GIT_CONFIG_GLOBAL: gitconfig } })
    expect(r.calls).toEqual([])
    expect(r.output).toMatch(/this run stays here — a test file is not sent.*tests\/x\.local\.test\.mjs/)
  })

  it('CONTROL: without it, the run goes (the file is sent)', async () => {
    const { dir } = withExcludes()
    const r = await runRemote(dir, { args: ['b.test', 'x.local'] })
    wentAway(r)
    expect(r.code).toBe(1)
  })

  const fromEnv: [string, (ignore: string) => Record<string, string>][] = [
    ['GIT_CONFIG_PARAMETERS', (ignore) => ({ GIT_CONFIG_PARAMETERS: `'core.excludesfile'='${ignore}'` })],
    ['GIT_CONFIG_COUNT / GIT_CONFIG_KEY_0 / GIT_CONFIG_VALUE_0', (ignore) => ({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.excludesFile', GIT_CONFIG_VALUE_0: ignore })],
  ]
  for (const [what, env] of fromEnv) {
    it(`core.excludesFile set in ${what} (an outer \`git -c\`): it does not reach the user's git, and the run goes`, async () => {
      const { dir, ignore } = withExcludes()
      // CONTROL of the measure: git itself reads it
      expect(execFileSync('git', ['-C', dir, 'status', '--porcelain', '--', 'tests'], { env: { ...process.env, ...env(ignore) }, encoding: 'utf8' })).not.toMatch(/x\.local/)
      const r = await runRemote(dir, { args: ['b.test', 'x.local'], env: env(ignore) })
      wentAway(r)
      expect(r.code).toBe(1)
    })
  }
})

describe('round 8, E: no agent and no forwarding on any ssh line', () => {
  it("ForwardAgent=no and ClearAllForwardings=yes come before the user's words on every call", async () => {
    const { sshTransport } = await import('../src/remote/transports.js')
    const home = tempDir()
    const log = join(home, 'ssh.log')
    await withFakeEnv({ FAKE_HOME: home, FAKE_SSH_LOG: log }, async () => {
      await sshTransport().probe({ name: 'box', transport: 'ssh', host: 'h', ssh: [fakeSsh(), '-p', '2222'] }, { answerMs: 30_000, signal: new AbortController().signal })
    })
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean)
    expect(calls.length).toBeGreaterThan(0)
    for (const c of calls) {
      const at = (s: string) => c.indexOf(s)
      expect(at('ForwardAgent=no')).toBeGreaterThan(-1)
      expect(at('ClearAllForwardings=yes')).toBeGreaterThan(-1)
      expect(at('ForwardAgent=no')).toBeLessThan(at('-p 2222'))
      expect(at('ClearAllForwardings=yes')).toBeLessThan(at('-p 2222'))
    }
  })

  it('a config file (-F) that forwards the agent and a port loses: ssh -G shows forwardagent no and no forwarding', () => {
    const cfg = join(tempDir(), 'config')
    writeFileSync(cfg, 'Host *\n  ForwardAgent yes\n  LocalForward 5999 localhost:22\n')
    const [cmd, ...pre] = sshLine({ name: 'box', transport: 'ssh', host: 'example.invalid', ssh: ['ssh', '-F', cfg] }, 9_000)
    const g = execFileSync(cmd!, [...pre, '-G', 'example.invalid'], { encoding: 'utf8', env: { ...process.env, HOME: tempDir() } })
    expect(g).toMatch(/^forwardagent no$/m)
    expect(g).toMatch(/^clearallforwardings yes$/m)
    expect(g).not.toMatch(/^localforward /m)
    // CONTROL of the measure: the same file alone forwards
    const raw = execFileSync('ssh', ['-F', cfg, '-G', 'example.invalid'], { encoding: 'utf8' })
    expect(raw).toMatch(/^forwardagent yes$/m)
    expect(raw).toMatch(/^localforward 5999/m)
  })
})
