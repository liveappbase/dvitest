// Pins REVIEW ROUND 9 of remote runs. Real vitest runs of the basic fixture sent to the fake target
// (test/support/local-transport.mjs), unit cells, and the transports with the fake ssh and rtest.
// Each failure cell has its control.
// - A, A SENT LINK THAT LEAVES THE TREE: any sent link, not only one on a test file's path, whose
//   text is absolute or climbs out of the tree (the link rule, shape.ts) reaches, on the target,
//   whatever the target has at that place. A test that imports a helper through such a link stays
//   here, with no transport call, and the line names the link. CONTROLS: the same helper inside the
//   tree goes and is RED there as here; a sent link whose text stays inside the tree goes, RED there
//   as here.
// - B, A DETOUR ON A LINK'S TEXT: every place a link's text walks through must be a folder that
//   holds a sent file (the link rule, shape.ts): through a folder git ignores, or one that does not
//   exist, the run stays here. CONTROL: the same link without the detour goes; a detour through a
//   sent folder is read through. And a text through another link (`self -> .` then `self/../x`)
//   stays here: the kernel climbs from where that link leads, the text from where it is.
// - C, EVERY SSH LINE: the probe, the history push (GIT_SSH_COMMAND), rsync's `-e`, the run, and
//   rtest's own (RTEST_SSH) each carry ForwardAgent=no and ClearAllForwardings=yes before the
//   user's own words. CONTROL: each of those calls was seen.
// - ROUND 6: every ssh line (the probe, the set-up, the push, rsync, the run) works under a login
//   shell that is not POSIX (test/support/strict-shell.sh).
// - D, RTEST'S OWN GIT: rtest asks git which files of the folder it sends are ignored, and leaves
//   them out (and deletes them from its mirror). Its git reads the user's config files as the send
//   list did (GIT_CONFIG_GLOBAL, XDG_CONFIG_HOME): an untracked file the send list holds is not
//   ignored there. CONTROL of the measure: with the files of HOME, the same git ignores it.
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { sentLinks, specPath } from '../src/remote/shape.js'
import { targetReceivePack } from '../src/remote/transports.js'
import type { TransportRun } from '../src/remote/types.js'
import { fakeRtest, fakeSsh, strictShell, withFakeEnv } from './support/fake-tools.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'
import { freshRemote, git, outsideRoot, runRemote } from './support/remote.js'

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
const put = (path: string, body: string) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, body)
}
const id = () => Math.random().toString(16).slice(2, 10)

describe('round 9, A: a sent link that leaves the tree, on no test path', () => {
  const IMPORTS = `import { it, expect } from 'vitest'\nimport { value } from '../lib/helper.mjs'\nit('helper says fixed', () => { expect(value).toBe('fixed') })\n`

  it('a tracked RELATIVE link out of the tree, imported by a test (the target has a green copy at that place): the run stays here, naming the link', async () => {
    const dir = freshRemote({}, outsideRoot())
    const name = `shared-${id()}`
    put(join(dirname(dir), name, 'helper.mjs'), `export const value = 'here'\n`)
    // the target's tree is in <dir>/target-root/run-<id>/<name>: a sibling of it holds a green copy
    put(join(dir, 'target-beside', name, 'helper.mjs'), `export const value = 'fixed'\n`)
    mkdirSync(join(dir, 'lib'))
    symlinkSync(`../../${name}/helper.mjs`, join(dir, 'lib', 'helper.mjs'))
    put(join(dir, 'tests', 'imp.test.mjs'), IMPORTS)
    commit(dir, 'import through a link out of the tree')
    const here = await runRemote(dir, { args: ['imp.test'], env: { DVITEST_LOCAL: '1' } })
    const away = await runRemote(dir, { args: ['imp.test'] })
    expect(here.code, here.output).toBe(1)
    expect(away.calls).toEqual([])
    expect(away.output).toMatch(/this run stays here — a sent link does not keep to the link rule.*: lib\/helper\.mjs \(leaves the tree\)\./)
    expect(away.code).toBe(1)
  })

  it('a tracked ABSOLUTE link to a file outside the tree: the run stays here, naming the link', async () => {
    const dir = freshRemote()
    const out = tempDir()
    put(join(out, 'helper.mjs'), `export const value = 'here'\n`)
    mkdirSync(join(dir, 'lib'))
    symlinkSync(join(out, 'helper.mjs'), join(dir, 'lib', 'helper.mjs'))
    put(join(dir, 'tests', 'imp.test.mjs'), IMPORTS)
    commit(dir, 'import through an absolute link')
    const away = await runRemote(dir, { args: ['imp.test'] })
    expect(away.calls).toEqual([])
    expect(away.output).toMatch(/this run stays here — a sent link does not keep to the link rule.*: lib\/helper\.mjs \(absolute\)\./)
    expect(away.code).toBe(1)
  })

  it('CONTROL: the same helper inside the tree: the run goes, RED there as here', async () => {
    const dir = freshRemote()
    put(join(dir, 'lib', 'helper.mjs'), `export const value = 'here'\n`)
    put(join(dir, 'tests', 'imp.test.mjs'), IMPORTS)
    commit(dir, 'import inside')
    const here = await runRemote(dir, { args: ['imp.test'], env: { DVITEST_LOCAL: '1' } })
    const away = await runRemote(dir, { args: ['imp.test'] })
    expect(here.code, here.output).toBe(1)
    wentAway(away)
    expect(away.code).toBe(1)
    expect(away.json).toEqual(here.json)
  })

  it('CONTROL: a sent link whose text stays inside the tree: the run goes, RED there as here', async () => {
    const dir = freshRemote()
    put(join(dir, 'shared', 'real.mjs'), `export const value = 'here'\n`)
    mkdirSync(join(dir, 'lib'))
    symlinkSync('../shared/real.mjs', join(dir, 'lib', 'helper.mjs'))
    put(join(dir, 'tests', 'imp.test.mjs'), IMPORTS)
    commit(dir, 'import through a link inside')
    const here = await runRemote(dir, { args: ['imp.test'], env: { DVITEST_LOCAL: '1' } })
    const away = await runRemote(dir, { args: ['imp.test'] })
    expect(here.code, here.output).toBe(1)
    wentAway(away)
    expect(away.code).toBe(1)
    expect(away.json).toEqual(here.json)
  })
})

describe("round 9, B: a detour on a link's text", () => {
  const tree = () => {
    const top = tempDir()
    mkdirSync(join(top, 'tests'))
    mkdirSync(join(top, 'ignoredfolder'))
    mkdirSync(join(top, 'shared'))
    writeFileSync(join(top, 'in.test.mjs'), '')
    writeFileSync(join(top, 'shared', 'kept.txt'), '')
    return top
  }
  const sent = (...more: string[]) => new Set(['in.test.mjs', 'shared/kept.txt', ...more])
  const at = (top: string, rel: string, s: Set<string>) => specPath(top, join(top, rel), s, sentLinks(top, [...s]))

  it('through a folder that holds no sent file, then `..`: the run stays here, naming the link', () => {
    const top = tree()
    symlinkSync('../ignoredfolder/../in.test.mjs', join(top, 'tests', 'k.test.mjs'))
    expect(at(top, 'tests/k.test.mjs', sent('tests/k.test.mjs'))).toMatchObject({ kind: 'link', link: 'tests/k.test.mjs', why: 'reaches what is not sent' })
  })

  it('through a folder that does not exist, then `..`: the run stays here, naming the link', () => {
    const top = tree()
    symlinkSync('../nothere/../in.test.mjs', join(top, 'tests', 'n.test.mjs'))
    expect(at(top, 'tests/n.test.mjs', sent('tests/n.test.mjs'))).toMatchObject({ kind: 'link', link: 'tests/n.test.mjs', why: 'reaches what is not sent' })
  })

  it('CONTROL: the same link without the detour, and a detour through a folder that holds a sent file: in', () => {
    const top = tree()
    symlinkSync('../in.test.mjs', join(top, 'tests', 'k.test.mjs'))
    symlinkSync('../shared/../in.test.mjs', join(top, 'tests', 's.test.mjs'))
    expect(at(top, 'tests/k.test.mjs', sent('tests/k.test.mjs'))).toEqual({ kind: 'in', rel: 'in.test.mjs', spelled: 'tests/k.test.mjs' })
    expect(at(top, 'tests/s.test.mjs', sent('tests/s.test.mjs'))).toEqual({ kind: 'in', rel: 'in.test.mjs', spelled: 'tests/s.test.mjs' })
  })

  it("`..` after a link: `self -> .` then `../self/../in.test.mjs` stays here (round 10: a text through another link breaks the link rule)", () => {
    const top = tree()
    symlinkSync('.', join(top, 'self'))
    symlinkSync('../self/../in.test.mjs', join(top, 'tests', 't.test.mjs'))
    expect(at(top, 'tests/t.test.mjs', sent('self', 'tests/t.test.mjs'))).toMatchObject({ kind: 'link', link: 'tests/t.test.mjs', why: 'through another link' })
  })

  it('a run whose test file is a tracked link through an ignored folder and back: it stays here, naming the file', async () => {
    const dir = freshRemote()
    put(join(dir, 'ignored', 'x.txt'), 'x\n')
    put(join(dir, 'shared', 'd.test.mjs'), `import { it } from 'vitest'\nit('green', () => {})\n`)
    symlinkSync('../ignored/../shared/d.test.mjs', join(dir, 'tests', 'd.test.mjs'))
    commit(dir, 'a detour')
    const away = await runRemote(dir, { args: ['tests/d.test'] })
    expect(away.calls).toEqual([])
    expect(away.output).toMatch(/this run stays here — a test file is reached through a link .*tests\/d\.test\.mjs/)
  })

  it('CONTROL: the same link without the detour: the run goes', async () => {
    const dir = freshRemote()
    put(join(dir, 'ignored', 'x.txt'), 'x\n')
    put(join(dir, 'shared', 'd.test.mjs'), `import { it } from 'vitest'\nit('green', () => {})\n`)
    symlinkSync('../shared/d.test.mjs', join(dir, 'tests', 'd.test.mjs'))
    commit(dir, 'no detour')
    const away = await runRemote(dir, { args: ['tests/d.test'] })
    wentAway(away)
    expect(away.code, away.output).toBe(0)
  })
})

/** A request a transport runs: one tracked file, its history in the tree's own .git. */
const request = (o: { transport: 'ssh' | 'rtest'; ssh: string[]; rtest?: string; top?: string }): TransportRun => {
  const top = o.top ?? tempDir()
  if (o.top === undefined) {
    git(top, 'init', '-q')
    writeFileSync(join(top, 'notes.txt'), 'n\n')
    git(top, 'add', '.')
    git(top, 'commit', '-qm', 'h')
  }
  return {
    target: { name: 'box', transport: o.transport, host: 'h', ssh: o.ssh, rtest: o.rtest },
    run: `${Date.now()}-1-${id()}`,
    top,
    cwd: top,
    script: 'true',
    history: { head: git(top, 'rev-parse', 'HEAD').trim(), base: null, repo: join(top, '.git') },
    gitDir: '.dvitest/git/k.git',
    signal: new AbortController().signal,
    onStderr: () => {},
    answerMs: 30_000,
    send: { dir: stageCopy(top, ['notes.txt']), files: ['notes.txt'] },
  } as TransportRun
}
/** A staged copy of `files` of `top`, in a folder of its own (as the start stages it: the folder
 *  that holds it holds nothing else). */
const stageCopy = (top: string, files: string[]): string => {
  const stage = join(tempDir(), 'repo')
  for (const f of files) {
    mkdirSync(dirname(join(stage, f)), { recursive: true })
    writeFileSync(join(stage, f), readFileSync(join(top, f)))
  }
  return stage
}

describe('round 9, C: no agent and no forwarding on EVERY ssh line', () => {
  const before = (line: string, user: string) => {
    const at = (s: string) => line.indexOf(s)
    expect(at(user), line).toBeGreaterThan(-1)
    expect(at('ForwardAgent=no'), line).toBeGreaterThan(-1)
    expect(at('ClearAllForwardings=yes'), line).toBeGreaterThan(-1)
    expect(at('ForwardAgent=no'), line).toBeLessThan(at(user))
    expect(at('ClearAllForwardings=yes'), line).toBeLessThan(at(user))
  }

  it('the ssh transport: the probe, the history push, rsync and the run', async () => {
    const { sshTransport } = await import('../src/remote/transports.js')
    const home = tempDir()
    const log = join(home, 'ssh.log')
    await withFakeEnv({ FAKE_HOME: home, FAKE_SSH_LOG: log }, async () => {
      const r = request({ transport: 'ssh', ssh: [fakeSsh(), '-p', '2222'] })
      await sshTransport().probe(r.target, { answerMs: 30_000, signal: new AbortController().signal })
      expect((await sshTransport().run(r)).code).toBe(0)
    })
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean)
    // CONTROL: every kind of call was seen
    expect(calls.some((c) => c.endsWith(' h true')), 'the probe').toBe(true)
    expect(calls.some((c) => c.includes(targetReceivePack(false))), 'the history push').toBe(true)
    expect(calls.some((c) => c.includes('rsync --server')), "rsync's").toBe(true)
    expect(calls.some((c) => c.includes('trap cleanup EXIT')), 'the run').toBe(true)
    for (const c of calls) before(c, '-p 2222')
  })

  it("the rtest transport: its history push, and rtest's own (RTEST_SSH)", async () => {
    const { rtestTransport } = await import('../src/remote/transports.js')
    const home = tempDir()
    const log = join(home, 'ssh.log')
    const rlog = join(home, 'rtest.log')
    await withFakeEnv({ FAKE_HOME: home, FAKE_SSH_LOG: log, FAKE_RTEST_LOG: rlog }, async () => {
      await rtestTransport().run(request({ transport: 'rtest', ssh: [fakeSsh(), '-p', '2222'], rtest: fakeRtest() }))
    })
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean)
    expect(calls.some((c) => c.includes(targetReceivePack(false))), 'the history push').toBe(true)
    const rtestSsh = readFileSync(rlog, 'utf8').split('\n').filter((l) => l.startsWith('RTEST_SSH='))
    expect(rtestSsh).toHaveLength(1)
    for (const c of [...calls, ...rtestSsh]) before(c, '-p 2222')
  })
})

describe("round 9, D: rtest's own git reads the user's config files", () => {
  /** A repository with an untracked file, and two places that ignore it: the files of HOME, and
   *  (when `own`) none in the files the user named. */
  const setup = () => {
    const base = tempDir()
    const top = join(base, 'repo')
    mkdirSync(top)
    git(top, 'init', '-q')
    writeFileSync(join(top, 'notes.txt'), 'n\n')
    git(top, 'add', '.')
    git(top, 'commit', '-qm', 'h')
    writeFileSync(join(top, 'extra.txt'), 'e\n')
    // HOME's files: ~/.gitconfig names an excludes file, and ~/.config/git/ignore ignores it too
    const home = join(base, 'home')
    put(join(home, 'home-ignore'), 'extra.txt\n')
    put(join(home, '.gitconfig'), `[core]\n\texcludesFile = ${join(home, 'home-ignore')}\n`)
    put(join(home, '.config', 'git', 'ignore'), 'extra.txt\n')
    // the user's own: an empty global config, and an XDG folder with no ignore file
    const own = join(base, 'own.gitconfig')
    writeFileSync(own, '')
    const xdg = join(base, 'xdg')
    mkdirSync(xdg)
    return { top, home, own, xdg }
  }
  const ignored = (rlog: string) =>
    readFileSync(rlog, 'utf8')
      .split('\n')
      .filter((l) => l.startsWith('IGNORED='))
      .map((l) => l.slice('IGNORED='.length))

  it('GIT_CONFIG_GLOBAL and XDG_CONFIG_HOME name an empty config and no ignore file: rtest ignores nothing the send list holds', async () => {
    const { rtestTransport } = await import('../src/remote/transports.js')
    const { top, home, own, xdg } = setup()
    // CONTROL of the measure: the user's git, as the send list asks it, does not ignore it; with HOME's files, git does
    const ask = (env: NodeJS.ProcessEnv) => execFileSync('git', ['-C', top, 'ls-files', '--others', '--ignored', '--exclude-standard'], { env, encoding: 'utf8' }).trim()
    const clean = { PATH: process.env.PATH, HOME: home }
    expect(ask({ ...clean, GIT_CONFIG_GLOBAL: own, XDG_CONFIG_HOME: xdg })).toBe('')
    expect(ask(clean)).toBe('extra.txt')
    const rlog = join(home, 'rtest.log')
    await withFakeEnv({ FAKE_HOME: home, FAKE_RTEST_LOG: rlog, HOME: home, GIT_CONFIG_GLOBAL: own, XDG_CONFIG_HOME: xdg }, async () => {
      const r = request({ transport: 'rtest', ssh: [fakeSsh()], rtest: fakeRtest(), top })
      await rtestTransport().run({ ...r, send: { dir: stageCopy(top, ['extra.txt', 'notes.txt']), files: ['extra.txt', 'notes.txt'] } })
    })
    expect(ignored(rlog)).toEqual([''])
  })
})

describe('round 6, P3(a): every ssh line works under a login shell that is not POSIX', () => {
  it('the ssh transport, with a history: the probe, the setup, the push, rsync and the run', async () => {
    const { sshTransport } = await import('../src/remote/transports.js')
    const home = tempDir()
    const log = join(home, 'ssh.log')
    const r = request({ transport: 'ssh', ssh: [fakeSsh()] })
    let err = ''
    r.onStderr = (b: Buffer) => void (err += b.toString())
    const res = await withFakeEnv({ FAKE_HOME: home, FAKE_SSH_LOG: log, FAKE_SSH_SHELL: strictShell() }, async () => {
      await sshTransport().probe(r.target, { answerMs: 30_000, signal: new AbortController().signal })
      return sshTransport().run(r)
    })
    expect(res.code, err).toBe(0)
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean)
    expect(calls.some((c) => c.includes(targetReceivePack(false))), 'the history push').toBe(true)
    expect(calls.some((c) => c.includes('rsync --server') || c.includes('--server')), "rsync's").toBe(true)
  })
})
