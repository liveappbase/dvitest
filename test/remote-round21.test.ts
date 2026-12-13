// Pins REVIEW ROUND 21 of remote runs. Real vitest runs of the basic fixture, and unit cells.
// - A, WHAT GOES TO THE TARGET IS SCANNED, ALL OF IT: before any transport call, the bytes each
//   target gets besides the files (its whole target script, the list of the sent paths, and the
//   target's own settings a transport passes on) go through the same content scan as the files. A
//   match keeps the run here, with one line that names the part (install, argument, branch,
//   requires, path) and the rule, never the value. One cell per input the scan did not read before
//   (the install command, a CLI word, the branch name, a requires value), each with a token-shaped
//   value in that input only; the spy is the ssh program the transport starts (rsync starts it too):
//   it is never started. CONTROL: clean values in all four inputs go, and the run is green.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it, onTestFinished } from 'vitest'
import { chooseRoute } from '../src/remote/route.js'
import { listSend, stageSend } from '../src/remote/sendcheck.js'
import type { TransportRun } from '../src/remote/types.js'
import { fakeRtest, fakeSsh, withFakeEnv } from './support/fake-tools.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'
import { freshRemote, git, runRemote, type RemoteSpec } from './support/remote.js'

afterAll(cleanupFixtures)

const put = (path: string, body: string) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, body)
}
const commit = (dir: string, msg: string) => {
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', msg)
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
}
const lines = (f: string): string[] => {
  try {
    return readFileSync(f, 'utf8').split('\n').filter(Boolean)
  } catch {
    return []
  }
}

/** A token-shaped value (GitHub's shape), made at run time so no file holds one. */
const TOKEN = ['ghp', 'R21x9Kq2Lm4Np6Rs8Tv0Wx3Yz5Ab7Cd9Ef1G'].join('_')

describe('round 21, A: every byte that goes to the target is scanned', () => {
  const SSH = fakeSsh()
  /** A tree whose one target is the REAL ssh transport with the fake ssh (a spawn spy): its far side
   *  is a home inside the tree's ignored `target-*` folder, so the target's copy finds the tree's
   *  node_modules above it. */
  const sshTree = (spec: RemoteSpec = {}) => {
    const dir = freshRemote({ ...spec, target: { transport: 'ssh', host: 'h', ssh: [SSH], ...spec.target } })
    return dir
  }
  const viaSsh = async (dir: string, args: string[], env: Record<string, string> = {}) => {
    const log = join(tempDir(), 'ssh.log')
    const home = join(dir, 'target-home')
    mkdirSync(home, { recursive: true })
    const r = await withFakeEnv({ FAKE_SSH_LOG: log, FAKE_HOME: home }, () => runRemote(dir, { args, env }))
    return { ...r, spawns: lines(log) }
  }
  const refused = (r: { spawns: string[]; output: string; calls: string[] }, part: string) => {
    expect(r.spawns, r.output).toEqual([])
    expect(r.calls).toEqual([])
    expect(r.output).toMatch(new RegExp(`dvitest: this run stays here, not on target "t1" — the ${part} that would go to the target looks like a credential \\(GitHub token\\)`))
    expect(r.output).not.toContain(TOKEN.slice(4, 16))
  }

  it('the install command, built from an environment variable at config load: nothing is started, and the line names the install', async () => {
    const dir = sshTree({ opts: { install: '__INSTALL__' } })
    const cfg = join(dir, 'vitest.config.mjs')
    writeFileSync(cfg, readFileSync(cfg, 'utf8').replace('"__INSTALL__"', "'printf %s ' + process.env.DVT_R21_VALUE + ' >/dev/null'"))
    commit(dir, 'install from env')
    refused(await viaSsh(dir, ['b.test'], { DVT_R21_VALUE: TOKEN }), 'install command')
  })

  it('a CLI word (`-t <token>`): nothing is started, and the line names the argument', async () => {
    const dir = sshTree()
    refused(await viaSsh(dir, ['b.test', '-t', TOKEN]), 'command-line argument')
  })

  it('the branch name: nothing is started, and the line names the branch', async () => {
    const dir = sshTree()
    git(dir, 'checkout', '-q', '-b', `fix/${TOKEN}`)
    refused(await viaSsh(dir, ['b.test']), 'branch name')
  })

  it('a requires value: nothing is started, and the line names the requires value', async () => {
    const dir = sshTree({ opts: { requires: { tools: [TOKEN] } } })
    refused(await viaSsh(dir, ['b.test']), 'requires value')
  })

  it('CONTROL: clean values in all four (an install, a CLI word, a branch, a requires value): the transport starts ssh, and the run is green', async () => {
    const dir = sshTree({ opts: { install: 'true', requires: { tools: ['node'] } } })
    git(dir, 'checkout', '-q', '-b', 'fix/plain-name')
    const r = await viaSsh(dir, ['b.test', '-t', 'b'])
    expect(r.spawns.length, r.output).toBeGreaterThan(0)
    expect(r.output).toMatch(/dvitest: started \S+/)
    expect(r.output).not.toMatch(/this run stays here/)
    expect(r.code, r.output).toBe(0)
  })
})

// - B, THE POOL FORM WITH TARGETS: `test: { pool: dvitest({ targets }) }` is a pool, and vitest calls
//   no plugin hook of a pool, so its targets could never be read: the run fails at its first test
//   file with one line that names the plugin form. CONTROLS: the plugin form goes; `pool: dvitest()`
//   with no targets runs here and says nothing.
describe('round 21, B: the pool form with targets', () => {
  const poolForm = (dir: string, targets: boolean) => {
    const cfg = join(dir, 'vitest.config.mjs')
    let text = readFileSync(cfg, 'utf8')
    text = text.replace(/plugins: \[witnessPlugin\(\{ \.\.\.\{\}, targets: \[(t\("t1"\))\] \}\), \],\n {2}test: \{ \.\.\.base \},/, (_m, t) => `plugins: [], test: { ...base, pool: witnessPlugin({ ${targets ? `targets: [${t}]` : ''} }) },`)
    expect(text).toContain('pool: witnessPlugin(')
    writeFileSync(cfg, text)
    commit(dir, 'the pool form')
  }
  const POOL_LINE = /dvitest: targets are set on dvitest\(\) used as a pool \(test\.pool\), and vitest calls no plugin hook of a pool, so the run cannot go to a target\. Use the plugin form: plugins: \[dvitest\(\{ targets \}\)\]/

  it('test.pool = dvitest({ targets }) and DVITEST_TARGET: no call, the run fails with the line that names the plugin form', async () => {
    const dir = freshRemote()
    poolForm(dir, true)
    const r = await runRemote(dir, { args: ['b.test'] })
    expect(r.calls, r.output).toEqual([])
    expect(r.output).toMatch(POOL_LINE)
    expect(r.code).not.toBe(0)
  })

  it('a plugin dvitest() whose config holds a pool-form dvitest({ targets }) (the plugin would replace it): the config load fails with the line; CONTROL: a pool-form dvitest() with no targets is replaced quietly', async () => {
    const { dvitest } = await import('../src/index.js')
    const pool = dvitest({ targets: [{ name: 't1', transport: 'ssh', host: 'h' }] })
    const plugin = dvitest() as { config: (c: { test?: Record<string, unknown> }) => void }
    expect(() => plugin.config({ test: { pool } })).toThrow(POOL_LINE)
    const plain = { test: { pool: dvitest() } as Record<string, unknown> }
    expect(() => plugin.config(plain)).not.toThrow()
    expect(plain.test.pool).toBe(plugin)
  })

  it('CONTROL: the plugin form goes', async () => {
    const dir = freshRemote()
    const r = await runRemote(dir, { args: ['b.test'] })
    expect(r.calls, r.output).toEqual(['probe t1', 'run t1'])
    expect(r.code, r.output).toBe(0)
  })

  it('CONTROL: test.pool = dvitest() with no targets: the run is here, green, and says nothing of targets', async () => {
    const dir = freshRemote()
    poolForm(dir, false)
    const r = await runRemote(dir, { args: ['b.test'] })
    expect(r.calls).toEqual([])
    expect(r.code, r.output).toBe(0)
    expect(r.output).not.toMatch(/dvitest: /)
  })
})

// - C, TARGETS IN THE ROOT CONFIG OF A PROJECT-BASED MONOREPO: vitest 5.1 calls `configureVitest`
//   only for each project's plugins, so a root `plugins: [dvitest({ targets })]` with
//   `test.projects: ['packages/*']` whose configs do not extend the root is never asked. Such a run
//   cannot go; it says so in one line, and how to fix it. The same when each project config carries
//   dvitest() with no targets. CONTROLS: inline projects with `extends: true` go; dvitest({ targets })
//   in each project config goes; no DVITEST_TARGET stays quiet.
describe('round 21, C: targets in the root config of a project-based monorepo', () => {
  const ROOT_LINE = /dvitest: this run stays here — the targets are set in the root config, and vitest calls a root plugin for a project only when the project extends the root config\. Put dvitest\(\{ targets \}\) in each project's config, or use `extends: true`\./
  const monorepo = (projectPlugin: 'none' | 'no-targets' | 'targets') => {
    const dir = freshRemote()
    const cfg = join(dir, 'vitest.config.mjs')
    const root = readFileSync(cfg, 'utf8')
    const tline = root.split('\n').find((l) => l.startsWith('const t = '))!
    writeFileSync(cfg, root.replace('test: { ...base },', "test: { projects: ['packages/*'] },"))
    for (const p of ['a', 'b']) {
      const plugin = projectPlugin === 'none' ? '' : projectPlugin === 'no-targets' ? 'witnessPlugin({})' : "witnessPlugin({ targets: [t('t1')] })"
      put(
        join(dir, 'packages', p, 'vitest.config.mjs'),
        `import { defineConfig } from 'vitest/config'\nimport { witnessPlugin } from 'dvt-harness/witness.mjs'\nimport { localTransport } from 'dvt-harness/local-transport.mjs'\n${tline}\nexport default defineConfig({ plugins: [${plugin}], test: { name: '${p}', include: ['*.test.mjs'] } })\n`,
      )
      put(join(dir, 'packages', p, `${p}.test.mjs`), "import { it } from 'vitest'\nit('ok', () => {})\n")
    }
    commit(dir, 'projects')
    return dir
  }

  it('the root carries the targets, the project configs carry no dvitest: the line, and no call', async () => {
    const r = await runRemote(monorepo('none'))
    expect(r.calls, r.output).toEqual([])
    expect(r.output).toMatch(ROOT_LINE)
    expect(r.code, r.output).toBe(0)
  })

  it('the root carries the targets, each project config carries dvitest() with no targets: the line, and no call', async () => {
    const r = await runRemote(monorepo('no-targets'))
    expect(r.calls, r.output).toEqual([])
    expect(r.output).toMatch(ROOT_LINE)
  })

  it('CONTROL: no DVITEST_TARGET: no line, no call', async () => {
    const r = await runRemote(monorepo('none'), { env: { DVITEST_TARGET: undefined } })
    expect(r.calls).toEqual([])
    expect(r.output).not.toMatch(/dvitest: this run stays here/)
    expect(r.code, r.output).toBe(0)
  })

  it('CONTROL: dvitest({ targets }) in each project config: the run goes', async () => {
    const r = await runRemote(monorepo('targets'))
    expect(r.calls, r.output).toEqual(['probe t1', 'run t1'])
    expect(r.output).not.toMatch(ROOT_LINE)
    expect(r.code, r.output).toBe(0)
  })

  it('CONTROL: inline projects with `extends: true`: the run goes', async () => {
    const dir = freshRemote()
    const cfg = join(dir, 'vitest.config.mjs')
    writeFileSync(cfg, readFileSync(cfg, 'utf8').replace('test: { ...base },', "test: { projects: [{ extends: true, test: { ...base, name: 'a' } }] },"))
    commit(dir, 'inline projects')
    const r = await runRemote(dir, { args: ['b.test'] })
    expect(r.calls, r.output).toEqual(['probe t1', 'run t1'])
    expect(r.output).not.toMatch(ROOT_LINE)
    expect(r.code, r.output).toBe(0)
  })
})

// - E, THE TOP'S FOLDER NAME: vitest names a project that has no name after the folder of its config
//   when no package.json there has a name (`resolveProjectName`: `basename(dir)`). The target's copy
//   of the tree is in a folder of the same name as this machine's top, so such a project has the
//   same name there, and the file-set check compares the same names. CONTROL: a named project.
describe('round 21, E: a project named after the top folder', () => {
  const unnamed = (name: string | null, target?: Record<string, unknown>) => {
    const dir = freshRemote({ target })
    const cfg = join(dir, 'vitest.config.mjs')
    const text = readFileSync(cfg, 'utf8')
    // the targets in the project's own config (the supported form), and the root lists that config
    writeFileSync(join(dir, 'vitest.unit.config.mjs'), text.replace('test: { ...base },', `test: { ...base${name === null ? '' : `, name: '${name}'`} },`))
    writeFileSync(cfg, "import { defineConfig } from 'vitest/config'\nexport default defineConfig({ test: { projects: ['./vitest.unit.config.mjs'] } })\n")
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    delete pkg.name
    writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg, null, 2))
    commit(dir, 'an unnamed project')
    return dir
  }

  it('a project with no name, beside a package.json with no name: the run goes, and is green', async () => {
    const r = await runRemote(unnamed(null), { args: ['b.test'] })
    expect(r.calls, r.output).toEqual(['probe t1', 'run t1'])
    expect(r.output).not.toMatch(/RED/)
    expect(r.code, r.output).toBe(0)
  })

  it('the same through the ssh transport (the fake ssh): the run goes, and is green', async () => {
    const dir = unnamed(null, { transport: 'ssh', host: 'h', ssh: [fakeSsh()] })
    const home = join(dir, 'target-home')
    mkdirSync(home, { recursive: true })
    const r = await withFakeEnv({ FAKE_HOME: home }, () => runRemote(dir, { args: ['b.test'] }))
    expect(r.output).toMatch(/dvitest: started \S+/)
    expect(r.output).not.toMatch(/RED/)
    expect(r.code, r.output).toBe(0)
  })

  it('CONTROL: the same project with a name: the run goes, and is green', async () => {
    const r = await runRemote(unnamed('unit'), { args: ['b.test'] })
    expect(r.calls, r.output).toEqual(['probe t1', 'run t1'])
    expect(r.code, r.output).toBe(0)
  })
})

// - D, THE RUN'S OWN TEMP FOLDER: on the target the run gets a fresh TMPDIR, a folder BESIDE its copy
//   of the tree in the run's own folder (`<run folder>/run-tmp`, the tree is
//   `<run folder>/<top's name>`), which goes with the run folder. The module net does not count a
//   module in that folder (by real path); a module anywhere else outside the tree still counts.
//   (i) a test that writes a module into os.tmpdir() during the run and imports it: the same verdict
//   here and there, and that TMPDIR is not under the top. (ii) CONTROL: a module put in the target's
//   temp folder BEFORE the run, and imported: RED there, with the module net's line.
describe('round 21, D: a module the run itself makes in its temp folder', () => {
  const GEN =
    "import { it, expect } from 'vitest'\nimport { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'\nimport { tmpdir } from 'node:os'\nimport { join } from 'node:path'\nimport { pathToFileURL } from 'node:url'\n" +
    "it('loads a generated module', async () => {\n  if (process.env.DVT_R21_OUT) writeFileSync(process.env.DVT_R21_OUT, JSON.stringify({ tmp: realpathSync(tmpdir()), top: realpathSync(process.cwd()) }))\n  const d = mkdtempSync(join(tmpdir(), 'gen-'))\n  const f = join(d, 'm.mjs')\n  writeFileSync(f, 'export default 7\\n')\n  const m = await import(pathToFileURL(f).href)\n  expect(m.default).toBe(7)\n})\n"

  it('(i) a module written into os.tmpdir() during the run and imported: green here, green there; TMPDIR is beside the tree, not in it', async () => {
    const dir = freshRemote({ opts: { env: ['DVT_R21_OUT'] } })
    put(join(dir, 'tests', 't.test.mjs'), GEN)
    commit(dir, 'a generated module')
    const here = await runRemote(dir, { args: ['t.test'], env: { DVITEST_LOCAL: '1' } })
    expect(here.code, here.output).toBe(0)
    const out = join(tempDir(), 'seen.json')
    const away = await runRemote(dir, { args: ['t.test'], env: { DVT_R21_OUT: out } })
    expect(away.calls, away.output).toEqual(['probe t1', 'run t1'])
    expect(away.output).not.toMatch(/RED/)
    expect(away.code, away.output).toBe(0)
    const seen = JSON.parse(readFileSync(out, 'utf8')) as { tmp: string; top: string }
    expect(seen.tmp.startsWith(`${seen.top}/`)).toBe(false)
    expect(seen.tmp).toBe(join(dirname(seen.top), 'run-tmp'))
    // dvitest#20: the part dvitest picked has no leading "." (a git ref part may not) and no "test"
    expect(seen.tmp.split('/').pop()).not.toMatch(/^\.|test/i)
  })

  it('(ii) CONTROL: a module put in the target\'s temp folder BEFORE the run, and imported: green here, RED there', async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'dvt-r21-')))
    const before = join(folder, 'm.mjs')
    writeFileSync(before, 'export default 7\n')
    onTestFinished(() => {
      unlinkSync(before)
      rmdirSync(folder)
    })
    const dir = freshRemote()
    put(join(dir, 'tests', 't.test.mjs'), `import { it, expect } from 'vitest'\nimport { pathToFileURL } from 'node:url'\nit('loads a module made before the run', async () => { const m = await import(pathToFileURL(${JSON.stringify(before)}).href); expect(m.default).toBe(7) })\n`)
    commit(dir, 'a module from before')
    const here = await runRemote(dir, { args: ['t.test'], env: { DVITEST_LOCAL: '1' } })
    expect(here.code, here.output).toBe(0)
    const away = await runRemote(dir, { args: ['t.test'] })
    expect(away.calls, away.output).toEqual(['probe t1', 'run t1'])
    expect(away.output).toMatch(/the run loaded a module from outside the tree on the target: .*m\.mjs.* — the run is RED/)
    expect(away.code).not.toBe(0)
  })
})

// - F, RTEST IS GIVEN THE FOLDER THAT HOLDS THE STAGED TREE (and only it): its run folder then holds
//   the tree under the top's own name, with the run's TMPDIR beside it; and it reads no
//   `.rtestignore` of the tree (one at the top of the folder it is given, which holds none).
describe('round 21, F: what rtest is given', () => {
  /** The rtest transport's run of a repository `top` (made by `make`), staged as the start stages it,
   *  with the fake rtest client: what it was given, and the transport's own stderr. */
  const rtestRun = async (make: (top: string) => void) => {
    const { rtestTransport } = await import('../src/remote/transports.js')
    const base = tempDir()
    const top = join(base, 'repo')
    mkdirSync(top)
    git(top, 'init', '-q')
    make(top)
    git(top, 'add', '.')
    git(top, 'commit', '-qm', 'h')
    const list = listSend(top, null)
    const stage = join(base, 'stage', 'repo')
    mkdirSync(stage, { recursive: true })
    const files = stageSend(list, stage)
    const home = tempDir()
    const rlog = join(home, 'rtest.log')
    let err = ''
    await withFakeEnv({ FAKE_HOME: home, FAKE_RTEST_LOG: rlog }, async () => {
      await rtestTransport().run({
        target: { name: 'box', transport: 'rtest', host: 'h', ssh: [fakeSsh()], rtest: fakeRtest() },
        run: `${Date.now()}-1-f`,
        top,
        cwd: top,
        script: 'true',
        history: { head: git(top, 'rev-parse', 'HEAD').trim(), base: null, repo: join(top, '.git') },
        gitDir: '.dvitest/git/k.git',
        signal: new AbortController().signal,
        onStderr: (c: Buffer) => {
          err += c.toString('utf8')
        },
        answerMs: 30_000,
        send: { dir: stage, files },
      } as unknown as TransportRun)
    })
    return { base, files, err, log: lines(rlog).join('\n') }
  }

  it('a TRACKED file an ignore rule matches (added with -f) is sent, and rtest\'s git ignores nothing: rtest is called', async () => {
    const r = await rtestRun((top) => {
      writeFileSync(join(top, '.gitignore'), '*.log\n')
      writeFileSync(join(top, 'kept.log'), 'k\n')
      git(top, 'add', '-f', 'kept.log')
    })
    expect(r.files).toContain('kept.log')
    expect(r.err).not.toMatch(/rtest's git ignores/)
    expect(r.log).toMatch(/^ARGS=/m)
    expect(r.log).toMatch(/^IGNORED=$/m)
  })

  it('-C names the folder that holds the staged tree, and that folder holds the tree only; rtest\'s git there ignores nothing', async () => {
    const { rtestTransport } = await import('../src/remote/transports.js')
    const base = tempDir()
    const top = join(base, 'repo')
    mkdirSync(top)
    git(top, 'init', '-q')
    writeFileSync(join(top, 'notes.txt'), 'n\n')
    writeFileSync(join(top, '.rtestignore'), 'notes.txt\n')
    git(top, 'add', '.')
    git(top, 'commit', '-qm', 'h')
    const list = listSend(top, null)
    const stage = join(base, 'stage', 'repo')
    mkdirSync(stage, { recursive: true })
    const files = stageSend(list, stage)
    const home = tempDir()
    const rlog = join(home, 'rtest.log')
    await withFakeEnv({ FAKE_HOME: home, FAKE_RTEST_LOG: rlog }, async () => {
      const r = {
        target: { name: 'box', transport: 'rtest', host: 'h', ssh: [fakeSsh()], rtest: fakeRtest() },
        run: `${Date.now()}-1-f`,
        top,
        cwd: top,
        script: 'true',
        history: { head: git(top, 'rev-parse', 'HEAD').trim(), base: null, repo: join(top, '.git') },
        gitDir: '.dvitest/git/k.git',
        signal: new AbortController().signal,
        onStderr: () => {},
        answerMs: 30_000,
        send: { dir: stage, files },
      } as unknown as TransportRun
      await rtestTransport().run(r)
    })
    const log = readFileSync(rlog, 'utf8')
    expect(log).toContain(`-C ${join(base, 'stage')} -- `)
    expect(readdirSync(join(base, 'stage'))).toEqual(['repo'])
    expect(log).toMatch(/^IGNORED=$/m)
    // CONTROL: the staged tree has the .rtestignore and the file it names
    expect(files).toEqual(expect.arrayContaining(['.rtestignore', 'notes.txt']))
  })
})

// - G, THE AUTO ROUTE WITH EVERY TARGET PARKED: the run stays here, and says so in one line; the
//   answer names the targets it fits (start.ts waits on them). CONTROL: a free local slot keeps it here quietly.
describe('round 21, G: the auto route with every target parked', () => {
  const shape = { watch: false, ui: false, update: false, coverage: false, mergeReports: false, standalone: false, browser: false, blobReporter: false, command: 'run' }
  const opts = { route: 'auto' as const, targets: [{ name: 'a', transport: 'ssh' as const, host: 'h' }] }
  it('every target parked: the run stays here, with a line', async () => {
    const c = await chooseRoute(opts, shape, { env: {}, localTraits: [], localSlotFree: async () => false, isParked: () => true })
    expect(c).toEqual({ kind: 'local', reason: 'no healthy target', quiet: false, stay: 'no healthy target', fit: opts.targets, fitsHere: true })
  })
  it('CONTROL: a target that answers and a free local slot: here, quietly', async () => {
    const c = await chooseRoute(opts, shape, { env: {}, localTraits: [], localSlotFree: async () => true, isParked: () => false })
    expect(c).toEqual({ kind: 'local', reason: 'a local slot is free', quiet: true, stay: 'local slot free' })
  })
})
