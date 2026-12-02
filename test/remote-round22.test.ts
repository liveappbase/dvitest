// Pins REVIEW ROUND 22 of remote runs. Real vitest runs of the basic fixture, and transport cells.
// - A, EVERY PROGRAM A TRANSPORT STARTS IS SCANNED WHERE IT IS STARTED: the full command line of
//   each ssh, rsync, git push and rtest a built-in transport starts, the bytes it writes to its
//   stdin (the run script), the folder it starts it in and the variables it sets for it go through
//   the content scan before the start, and the whole run is rehearsed that way before its first
//   start (the probe included). A match keeps the run here with one line that names the part (e.g.
//   "rsync command line") and the rule, never the value; nothing is started. Round 21 scanned named
//   inputs and then put the top's folder name into rsync's destination and the wrapper's `cd`, so
//   the cells use inputs no named part holds: the top's folder name (explicit gitDir: `ghp_` + 36;
//   default gitDir: `github_pat_` + 82, longer than the store's name keeps) and the start folder
//   (a folder named like a token that holds no sent file), each through the real ssh transport with
//   the fake ssh as the spy (rsync and git push start it too); and rtest's start folder, whose
//   client is never started. CONTROLS: a plain top folder name goes green; a plain start folder that
//   holds no sent file passes the scan (ssh is started); one that holds sent files goes green; rtest
//   with a plain start folder is started.
// - B, PROJECT CONFIGS THAT MIX dvitest() AND dvitest({ targets }): the first dvitest plugin to see
//   a start takes it, so when it has no targets a later project's dvitest({ targets }) cannot send
//   the run; with DVITEST_TARGET such a run stays here with one line that says to put the same
//   dvitest({ targets }) in each project's config or use `extends: true`. The same for a root
//   dvitest() that an inline `extends: true` project gets, before a project's own targets.
//   CONTROLS: the swapped order goes unchanged; no DVITEST_TARGET says nothing and calls nothing.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { listSend, stageSend } from '../src/remote/sendcheck.js'
import type { TransportRun } from '../src/remote/types.js'
import { fakeRtest, fakeSsh, withFakeEnv } from './support/fake-tools.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'
import { freshRemote, git, runRemote, writeRemoteConfig, type RemoteSpec } from './support/remote.js'

afterAll(cleanupFixtures)

const put = (path: string, body: string) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, body)
}
const commit = (dir: string, msg: string) => {
  git(dir, 'add', '-A')
  git(dir, 'commit', '--allow-empty', '-qm', msg)
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
}
const lines = (f: string): string[] => {
  try {
    return readFileSync(f, 'utf8').split('\n').filter(Boolean)
  } catch {
    return []
  }
}

/** Token-shaped values (GitHub's shapes), made at run time so no file holds one. */
const TOKEN = ['ghp', 'R22x9Kq2Lm4Np6Rs8Tv0Wx3Yz5Ab7Cd9Ef1G'].join('_')
const PAT = ['github', 'pat', '11AAAAAAA0R22x9Kq2Lm4Np6Rs8Tv0Wx3Yz5Ab7Cd9Ef1G_R22x9Kq2Lm4Np6Rs8Tv0Wx3Yz5Ab7Cd9Ef1GxyzAB'].join('_')

describe('round 22, A: every program a transport starts is scanned where it is started', () => {
  const SSH = fakeSsh()
  /** A tree in a folder named `name`, whose one target is the REAL ssh transport with the fake ssh
   *  (the spy); `gitDir: false` leaves the history folder to its default (it holds the top's name). */
  const sshTree = (name: string, gitDir = true, extra: Record<string, unknown> = {}) => {
    const side = tempDir()
    const spec: RemoteSpec = {
      target: { transport: 'ssh', host: 'h', ssh: [SSH], gitDir: gitDir ? join(side, 'git') : undefined, ...extra, env: { DVITEST_QUEUE_DIR: join(side, 'q'), DVITEST_CACHE_DIR: join(side, 'c') } },
    }
    const first = freshRemote(spec)
    const dir = join(tempDir(), name)
    renameSync(first, dir)
    writeRemoteConfig(dir, spec)
    commit(dir, 'moved')
    return dir
  }
  const viaSsh = async (dir: string, cwd?: string) => {
    const log = join(tempDir(), 'ssh.log')
    const home = join(dir, 'target-home')
    mkdirSync(home, { recursive: true })
    const r = await withFakeEnv({ FAKE_SSH_LOG: log, FAKE_HOME: home }, () => runRemote(dir, { args: ['b.test'], cwd }))
    return { ...r, spawns: lines(log) }
  }
  const refused = (r: { spawns: string[]; output: string; calls: string[] }, value: string, part: RegExp) => {
    expect(r.spawns, r.output).toEqual([])
    const m = /dvitest: this run stays here, not on target "t1" — the (.+?) that would go to the target looks like a credential \(GitHub token\)\. Remove it, or run here\./.exec(r.output)
    expect(m, r.output).not.toBeNull()
    expect(m![1]).toMatch(part)
    expect(r.output.match(/dvitest: this run stays here/g)).toHaveLength(1)
    // vitest's own output here names the top; dvitest's lines never name the value
    expect(r.output.split('\n').filter((l) => l.startsWith('dvitest:') && l.includes(value.slice(4, 20)))).toEqual([])
  }
  const goes = (r: { spawns: string[]; output: string; code: number | null }) => {
    expect(r.spawns.length, r.output).toBeGreaterThan(0)
    expect(r.output).toMatch(/dvitest: started \S+/)
    expect(r.output).not.toMatch(/this run stays here/)
    expect(r.code, r.output).toBe(0)
  }

  it('a top folder named like a token, with an explicit gitDir: nothing is started, and the line names the part', async () => {
    refused(await viaSsh(sshTree(TOKEN)), TOKEN, /^(git push|rsync|ssh) command line$/)
  })

  it('a top folder named like a fine-grained token, longer than the default history folder keeps: nothing is started, and the line names the part', async () => {
    refused(await viaSsh(sshTree(PAT, false)), PAT, /^(git push|rsync|ssh) command line$/)
  })

  it('a top folder named like a token, with no history pushed (so only rsync and the wrapper hold it): nothing is started, and the line names rsync', async () => {
    refused(await viaSsh(sshTree(TOKEN, true, { history: false })), TOKEN, /^rsync command line$/)
  })

  it('a start folder named like a token that holds no sent file: nothing is started, and the line names the part', async () => {
    const dir = sshTree('plain-top')
    const start = join(dir, TOKEN)
    mkdirSync(start)
    refused(await viaSsh(dir, start), TOKEN, /^ssh command line$/)
  })

  it('CONTROL: a plain top folder name: the transport starts ssh, and the run is green', async () => {
    goes(await viaSsh(sshTree('plain-top')))
  })

  it('CONTROL: a plain start folder that holds no sent file: the scan lets it through (ssh is started)', async () => {
    const dir = sshTree('plain-top')
    const start = join(dir, 'empty-start')
    mkdirSync(start)
    const r = await viaSsh(dir, start)
    expect(r.spawns.length, r.output).toBeGreaterThan(0)
    expect(r.output).not.toMatch(/looks like a credential/)
  })

  it('CONTROL: a plain start folder that holds sent files: the run goes, and is green', async () => {
    const dir = sshTree('plain-top')
    goes(await viaSsh(dir, join(dir, 'tests')))
  })

  /** The rtest transport's run of a repository whose start folder is `startName` (it holds no sent
   *  file), with the fake rtest and the fake ssh: what rtest was given, and how the run ended. */
  const rtestFrom = async (startName: string) => {
    const { rtestTransport } = await import('../src/remote/transports.js')
    const base = tempDir()
    const top = join(base, 'repo')
    mkdirSync(join(top, startName), { recursive: true })
    git(top, 'init', '-q')
    writeFileSync(join(top, 'a.txt'), 'a\n')
    git(top, 'add', '.')
    git(top, 'commit', '-qm', 'h')
    const stage = join(base, 'stage', 'repo')
    mkdirSync(stage, { recursive: true })
    const files = stageSend(listSend(top, null), stage)
    const home = tempDir()
    const rlog = join(home, 'rtest.log')
    let thrown = ''
    await withFakeEnv({ FAKE_HOME: home, FAKE_RTEST_LOG: rlog }, async () => {
      try {
        await rtestTransport().run({
          target: { name: 'box', transport: 'rtest', host: 'h', ssh: [fakeSsh()], rtest: fakeRtest() },
          run: `${Date.now()}-1-f`,
          top,
          cwd: join(top, startName),
          script: 'true',
          history: null,
          gitDir: '.dvitest/git/k.git',
          signal: new AbortController().signal,
          onStderr: () => {},
          answerMs: 30_000,
          send: { dir: stage, files },
        } as unknown as TransportRun)
      } catch (e) {
        thrown = (e as Error).message
      }
    })
    return { thrown, log: lines(rlog).join('\n') }
  }

  it('rtest, a start folder named like a token that holds no sent file: the rtest client is never started, and the failure names the part', async () => {
    const r = await rtestFrom(TOKEN)
    expect(r.log).not.toMatch(/^ARGS=/m)
    expect(r.thrown).toMatch(/the rtest working folder that would go to the target looks like a credential \(GitHub token\)/)
    expect(r.thrown).not.toContain(TOKEN.slice(4, 20))
  })

  it('CONTROL: rtest, a plain start folder: the rtest client is started', async () => {
    const r = await rtestFrom('empty-start')
    expect(r.thrown).toBe('')
    expect(r.log).toMatch(/^ARGS=/m)
  })
})

describe('round 22, B: project configs that mix dvitest() and dvitest({ targets })', () => {
  const MIXED_LINE =
    /dvitest: this run stays here — the targets are set in only some project configs, and a dvitest\(\) with no targets took the run first\. Put the same dvitest\(\{ targets \}\) in each project's config, or use `extends: true`\./g
  const projectConfig = (tline: string, p: string, plugin: string) =>
    `import { defineConfig } from 'vitest/config'\nimport { witnessPlugin } from 'dvt-harness/witness.mjs'\nimport { localTransport } from 'dvt-harness/local-transport.mjs'\n${tline}\nexport default defineConfig({ plugins: [${plugin}], test: { name: '${p}', include: ['*.test.mjs'] } })\n`
  /** A project-based tree: the root lists packages/*, each package's config holds its own plugin. */
  const monorepo = (plugins: Record<string, string>) => {
    const dir = freshRemote()
    const cfg = join(dir, 'vitest.config.mjs')
    const tline = readFileSync(cfg, 'utf8').split('\n').find((l) => l.startsWith('const t = '))!
    writeFileSync(cfg, "import { defineConfig } from 'vitest/config'\nexport default defineConfig({ test: { projects: ['packages/*'] } })\n")
    for (const [p, plugin] of Object.entries(plugins)) {
      put(join(dir, 'packages', p, 'vitest.config.mjs'), projectConfig(tline, p, plugin))
      put(join(dir, 'packages', p, `${p}.test.mjs`), "import { it } from 'vitest'\nit('ok', () => {})\n")
    }
    commit(dir, 'projects')
    return dir
  }
  const TARGETS = "witnessPlugin({ targets: [t('t1')] })"
  const PLAIN = 'witnessPlugin({})'

  it('a: dvitest(), b: dvitest({ targets }), DVITEST_TARGET=t1: one line, and no call', async () => {
    const r = await runRemote(monorepo({ a: PLAIN, b: TARGETS }))
    expect(r.calls, r.output).toEqual([])
    expect(r.output.match(MIXED_LINE), r.output).toHaveLength(1)
    expect(r.code, r.output).toBe(0)
  })

  it('a root dvitest() that an inline `extends: true` project gets, before a project config with dvitest({ targets }): one line, and no call', async () => {
    const dir = freshRemote()
    const cfg = join(dir, 'vitest.config.mjs')
    const root = readFileSync(cfg, 'utf8')
    const tline = root.split('\n').find((l) => l.startsWith('const t = '))!
    writeFileSync(
      cfg,
      root
        .replace(/plugins: \[witnessPlugin\(\{ \.\.\.\{\}, targets: \[t\("t1"\)\] \}\), \],/, 'plugins: [witnessPlugin({})],')
        .replace('test: { ...base },', "test: { projects: [{ extends: true, test: { ...base, name: 'inline' } }, 'packages/b'] },"),
    )
    expect(readFileSync(cfg, 'utf8')).toContain('plugins: [witnessPlugin({})],')
    put(join(dir, 'packages', 'b', 'vitest.config.mjs'), projectConfig(tline, 'b', TARGETS))
    put(join(dir, 'packages', 'b', 'b.test.mjs'), "import { it } from 'vitest'\nit('ok', () => {})\n")
    commit(dir, 'inline and package')
    const r = await runRemote(dir)
    expect(r.calls, r.output).toEqual([])
    expect(r.output.match(MIXED_LINE), r.output).toHaveLength(1)
  })

  it('CONTROL: a: dvitest({ targets }), b: dvitest(): the run goes, and says nothing of mixed configs', async () => {
    const r = await runRemote(monorepo({ a: TARGETS, b: PLAIN }))
    expect(r.calls, r.output).toEqual(['probe t1', 'run t1'])
    expect(r.output).not.toMatch(MIXED_LINE)
    expect(r.code, r.output).toBe(0)
  })

  it('CONTROL: a: dvitest(), b: dvitest({ targets }), no DVITEST_TARGET: no line, no call', async () => {
    const r = await runRemote(monorepo({ a: PLAIN, b: TARGETS }), { env: { DVITEST_TARGET: undefined } })
    expect(r.calls).toEqual([])
    expect(r.output).not.toMatch(/dvitest: this run stays here/)
    expect(r.code, r.output).toBe(0)
  })
})
