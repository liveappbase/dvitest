// Pins REVIEW ROUND 10 of remote runs. Unit cells of the supported shape and the transports, and real
// vitest runs of the basic fixture sent to the fake target (test/support/local-transport.mjs). Each
// failure cell has its control.
// - A, THE LINK RULE (shape.ts): a sent link goes only when (1) neither its path nor its text holds a
//   backslash, (2) its text is relative, (3) its text, joined to its own folder and normalised BY
//   TEXT, stays inside the tree, (4) every place that text walks through is on the target (a folder
//   that holds a sent file; at the end, a sent file too), (5) none of those places, and no folder of
//   the link's own path, is a link here. So the kernel's reading and the text's reading are the same
//   path. Each rule has a unit cell that only it decides (the reason in the line is that rule's), and
//   whole runs: a link out of the tree through an ignored folder, through node_modules (made by the
//   install step on the target), `deep -> a/b/c` then `deep/../..` (as a helper and as a test file),
//   and a backslash in a link's name: each stays here. CONTROLS that go: a detour through a sent
//   folder, and a folder link of the shape a real project has (`.agents/skills/land`), whose files
//   arrive.
// - B, RTEST'S VIEW OF THE STAGE: an ignore file that is ignored itself, and so not sent, can un-ignore
//   a file here; in the staged copy git then ignores that sent file, and rtest would leave it out (and
//   delete it from its mirror). Before rtest is called, the transport asks git in the staged folder,
//   with rtest's own environment, what it ignores: a non-empty answer keeps the run off the target,
//   with a line. CONTROL: plain ignores, an empty answer, rtest is called.
// - C, A LINK CHANGED WHILE STAGED: the staged links are compared with the links the shape check
//   read; a difference keeps the run here. CONTROL: no change, no difference.
import { mkdirSync, readFileSync, readlinkSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { listSend, stageSend } from '../src/remote/sendcheck.js'
import { linksMoved, sentLinks, supportedShape, type ShapeFacts } from '../src/remote/shape.js'
import type { TransportRun } from '../src/remote/types.js'
import { fakeRtest, fakeSsh, withFakeEnv } from './support/fake-tools.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'
import { freshRemote, git, runRemote } from './support/remote.js'

afterAll(cleanupFixtures)

const put = (path: string, body: string) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, body)
}
const link = (top: string, rel: string, text: string) => {
  mkdirSync(dirname(join(top, rel)), { recursive: true })
  symlinkSync(text, join(top, rel))
}
const commit = (dir: string, msg: string) => {
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', msg)
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
}
const id = () => Math.random().toString(16).slice(2, 10)
const wentAway = (r: { calls: string[]; output: string }) => {
  expect(r.calls).toEqual(['probe t1', 'run t1'])
  expect(r.output).toMatch(/dvitest: started \S+/)
  expect(r.output).not.toMatch(/this run stays here/)
}

/** The shape facts of a tree at `top` (a real path): every item passes but the links and specs.
 *  `links` is every sent path that is a link here, with its text. */
const facts = (top: string, sent: string[], specs: string[] = []): ShapeFacts => {
  const links = new Map<string, string>()
  for (const s of sent) {
    try {
      links.set(s, readlinkSync(join(top, s)))
    } catch {
      // not a link
    }
  }
  return {
    history: null,
    nested: [],
    filters: [],
    top,
    specs: specs.map((s) => join(top, s)),
    sent,
    links,
    ownAllowOnly: [],
    ssh: [],
    selection: null,
    folders: { content: [], queue: null },
  } as ShapeFacts
}

describe('round 10, A: the link rule, one rule at a time', () => {
  /** A tree with sent files at shared/x.mjs, in.test.mjs and .claude/skills/land/SKILL.md, a folder
   *  that holds no sent file (ignored/), and one that does (lib2/). */
  const tree = () => {
    const top = tempDir()
    for (const f of ['shared/x.mjs', 'in.test.mjs', 'lib2/x.mjs', '.claude/skills/land/SKILL.md', 'ignored/x.mjs', 'a/b/c/keep.txt', 'a/b/x.mjs']) put(join(top, f), '')
    return top
  }
  const SENT = ['shared/x.mjs', 'in.test.mjs', 'lib2/x.mjs', '.claude/skills/land/SKILL.md', 'a/b/c/keep.txt', 'a/b/x.mjs']
  /** The (h) line for one link: item `links`, and the link named with its reason. */
  const refused = (top: string, sent: string[], rel: string, why: string) => {
    const f = supportedShape(facts(top, sent))
    expect(f?.item, f?.line).toBe('links')
    expect(f?.line).toContain(`${rel} (${why})`)
    expect(f?.journal).not.toMatch(/(^|\s)\//)
  }

  it('(1) a backslash in the link\'s path, its text a plain path to a sent file: stays here', () => {
    const top = tree()
    link(top, 'lib/a\\b.mjs', '../shared/x.mjs')
    refused(top, [...SENT, 'lib/a\\b.mjs'], 'lib/a\\b.mjs', 'a backslash')
  })

  it("(1) a backslash in the link's text: stays here", () => {
    const top = tree()
    link(top, 'lib/c.mjs', '..\\shared\\x.mjs')
    refused(top, [...SENT, 'lib/c.mjs'], 'lib/c.mjs', 'a backslash')
  })

  it('(2) an absolute text: stays here', () => {
    const top = tree()
    link(top, 'lib/h.mjs', '/x.mjs')
    refused(top, [...SENT, 'lib/h.mjs', 'lib/x.mjs'], 'lib/h.mjs', 'absolute')
  })

  it('(3) a text that leaves the tree by text, also through an ignored folder and back: stays here', () => {
    const top = tree()
    link(top, 'lib/h.mjs', '../../shared-x/helper.mjs')
    refused(top, [...SENT, 'lib/h.mjs'], 'lib/h.mjs', 'leaves the tree')
    const top2 = tree()
    link(top2, 'lib/h.mjs', '../ignored/../../shared-x/helper.mjs')
    refused(top2, [...SENT, 'lib/h.mjs'], 'lib/h.mjs', 'leaves the tree')
  })

  it('(3) `deep -> a/b/c` then `deep/../../x`: the kernel stays inside, the text leaves: stays here', () => {
    const top = tree()
    link(top, 'deep', 'a/b/c')
    link(top, 'h.mjs', 'deep/../../h-x.mjs')
    refused(top, [...SENT, 'deep', 'h.mjs'], 'h.mjs', 'leaves the tree')
  })

  it('(4) a text that reaches a file that is not sent, or walks through a folder that holds no sent file: stays here', () => {
    const top = tree()
    link(top, 'lib/h.mjs', '../ignored/x.mjs')
    refused(top, [...SENT, 'lib/h.mjs'], 'lib/h.mjs', 'reaches what is not sent')
    const top2 = tree()
    link(top2, 'lib/h.mjs', '../ignored/../shared/x.mjs')
    refused(top2, [...SENT, 'lib/h.mjs'], 'lib/h.mjs', 'reaches what is not sent')
  })

  it('(5) `self -> .`, then `../self/../in.test.mjs`: by text the sent in.test.mjs, by the kernel outside the tree: stays here', () => {
    // the round 9 pin, made to need rule 5 alone: its end is a sent file now (it was a missing one,
    // which rule 4 refuses before rule 5 is asked)
    const top = tree()
    link(top, 'self', '.')
    link(top, 'tests/t.test.mjs', '../self/../in.test.mjs')
    refused(top, [...SENT, 'self', 'tests/t.test.mjs'], 'tests/t.test.mjs', 'through another link')
  })

  it('(5) `deep -> a/b/c`, then `deep/../x.mjs`: by text x.mjs, by the kernel a/b/x.mjs: stays here', () => {
    const top = tree()
    put(join(top, 'x.mjs'), '')
    link(top, 'deep', 'a/b/c')
    link(top, 'h.mjs', 'deep/../x.mjs')
    refused(top, [...SENT, 'x.mjs', 'deep', 'h.mjs'], 'h.mjs', 'through another link')
  })

  it('(5) a link to a link (a chain): stays here', () => {
    const top = tree()
    link(top, 'b.mjs', 'shared/x.mjs')
    link(top, 'a.mjs', 'b.mjs')
    refused(top, [...SENT, 'a.mjs', 'b.mjs'], 'a.mjs', 'through another link')
  })

  it('CONTROL: a plain link, a detour through a sent folder, a link to its own folder, and a folder link like `.agents/skills/land`: they go', () => {
    const top = tree()
    link(top, 'lib/plain.mjs', '../shared/x.mjs')
    link(top, 'lib/helper.mjs', '../shared/../lib2/x.mjs')
    link(top, 'self', '.')
    link(top, '.agents/skills/land', '../../.claude/skills/land')
    expect(supportedShape(facts(top, [...SENT, 'lib/plain.mjs', 'lib/helper.mjs', 'self', '.agents/skills/land']))).toBeNull()
  })

  it('a TEST FILE reached through `deep/../..` (the kernel reaches a sent test file inside, the text leaves): stays here, naming it', () => {
    const top = tree()
    put(join(top, 'a', 'k-x.test.mjs'), '')
    link(top, 'deep', 'a/b/c')
    link(top, 'tests/k.test.mjs', '../deep/../../k-x.test.mjs')
    const f = supportedShape(facts(top, [...SENT, 'a/k-x.test.mjs', 'deep', 'tests/k.test.mjs'], ['tests/k.test.mjs']))
    expect(f?.item, f?.line).toBe('specs')
    expect(f?.line).toMatch(/a test file is reached through a link .*tests\/k\.test\.mjs \(link tests\/k\.test\.mjs: leaves the tree\)/)
  })

  it('CONTROL: a test file through a sent folder link that keeps to the rule: it goes', () => {
    const top = tree()
    put(join(top, 'shared', 'y.test.mjs'), '')
    link(top, 'tests/local', '../shared')
    expect(supportedShape(facts(top, [...SENT, 'shared/y.test.mjs', 'tests/local'], ['tests/local/y.test.mjs']))).toBeNull()
  })
})

describe('round 10, A: whole runs of the link rule', () => {
  const IMPORTS = `import { it, expect } from 'vitest'\nimport { value } from '../lib/helper.mjs'\nit('helper says fixed', () => { expect(value).toBe('fixed') })\n`
  /** A helper out of the tree: 'here' next to the tree, 'fixed' next to the target's run folder. */
  const outside = (dir: string, file: string, body: (v: string) => string) => {
    const name = `shared-${id()}`
    put(join(dirname(dir), name, file), body('here'))
    put(join(dir, 'target-root', name, file), body('fixed'))
    return name
  }
  const helper = (v: string) => `export const value = '${v}'\n`

  it('`lib/helper.mjs -> ../ignored/../../shared-x/helper.mjs`: the run stays here, naming the link', async () => {
    const dir = freshRemote()
    const name = outside(dir, 'helper.mjs', helper)
    put(join(dir, 'ignored', 'x.txt'), 'x\n')
    link(dir, 'lib/helper.mjs', `../ignored/../../${name}/helper.mjs`)
    put(join(dir, 'tests', 'imp.test.mjs'), IMPORTS)
    commit(dir, 'detour out')
    const away = await runRemote(dir, { args: ['imp.test'] })
    expect(away.calls).toEqual([])
    expect(away.output).toMatch(/this run stays here — a sent link does not keep to the link rule.*lib\/helper\.mjs \(leaves the tree\)/)
    expect(away.code).toBe(1)
  })

  it('the same through node_modules, which the install step makes on the target: the run stays here', async () => {
    const dir = freshRemote({ opts: { install: 'mkdir -p node_modules' } })
    const name = outside(dir, 'helper.mjs', helper)
    put(join(dir, 'node_modules', '.keep'), '')
    link(dir, 'lib/helper.mjs', `../node_modules/../../${name}/helper.mjs`)
    put(join(dir, 'tests', 'imp.test.mjs'), IMPORTS)
    commit(dir, 'detour through node_modules')
    const away = await runRemote(dir, { args: ['imp.test'] })
    expect(away.calls).toEqual([])
    expect(away.output).toMatch(/this run stays here — a sent link does not keep to the link rule.*lib\/helper\.mjs \(leaves the tree\)/)
  })

  it('`deep -> a/b/c` and `h.mjs -> deep/../../h-x.mjs`, imported by a test: the run stays here', async () => {
    const dir = freshRemote()
    const name = `h-${id()}.mjs`
    put(join(dirname(dir), name), helper('here'))
    put(join(dir, 'target-root', name), helper('fixed'))
    put(join(dir, 'a', 'b', 'c', 'keep.txt'), 'k\n')
    put(join(dir, 'a', name), helper('inside'))
    link(dir, 'deep', 'a/b/c')
    link(dir, 'h.mjs', `deep/../../${name}`)
    put(join(dir, 'tests', 'imp.test.mjs'), `import { it, expect } from 'vitest'\nimport { value } from '../h.mjs'\nit('fixed', () => { expect(value).toBe('fixed') })\n`)
    commit(dir, 'deep')
    const away = await runRemote(dir, { args: ['imp.test'] })
    expect(away.calls).toEqual([])
    expect(away.output).toMatch(/this run stays here — a sent link does not keep to the link rule.*h\.mjs \(leaves the tree\)/)
  })

  it('a TEST FILE that is `tests/k.test.mjs -> ../deep/../../k-x.test.mjs`, `deep -> a/b/c`: the run stays here', async () => {
    const dir = freshRemote()
    put(join(dir, 'a', 'b', 'c', 'keep.txt'), 'k\n')
    put(join(dir, 'a', 'k-x.test.mjs'), `import { it } from 'vitest'\nit('green', () => {})\n`)
    link(dir, 'deep', 'a/b/c')
    link(dir, 'tests/k.test.mjs', '../deep/../../k-x.test.mjs')
    commit(dir, 'a test through deep')
    const away = await runRemote(dir, { args: ['tests/k.test'] })
    expect(away.calls).toEqual([])
    // vitest may name the test file by the path the kernel reaches: then the link item names it
    expect(away.output).toMatch(/this run stays here — a (test file is reached through a link|sent link does not keep to the link rule).*tests\/k\.test\.mjs/)
  })

  it('a tracked `lib/a\\b.txt -> ../../shared-x/h.txt`, read by a test: the run stays here', async () => {
    const dir = freshRemote()
    const name = outside(dir, 'h.txt', (v) => v)
    link(dir, 'lib/a\\b.txt', `../../${name}/h.txt`)
    put(
      join(dir, 'tests', 'imp.test.mjs'),
      `import { it, expect } from 'vitest'\nimport { readFileSync } from 'node:fs'\nimport { dirname, join } from 'node:path'\nimport { fileURLToPath } from 'node:url'\nit('fixed', () => { expect(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'a\\\\b.txt'), 'utf8')).toBe('fixed') })\n`,
    )
    commit(dir, 'backslash')
    const away = await runRemote(dir, { args: ['imp.test'] })
    expect(away.calls).toEqual([])
    expect(away.output).toMatch(/this run stays here — a sent link does not keep to the link rule.*lib\/a\\b\.txt \(a backslash\)/)
  })

  it('CONTROL: `lib/helper.mjs -> ../shared/../lib2/x.mjs` through a sent folder: the run goes, RED there as here', async () => {
    const dir = freshRemote()
    put(join(dir, 'shared', 'keep.txt'), 'k\n')
    put(join(dir, 'lib2', 'x.mjs'), helper('here'))
    link(dir, 'lib/helper.mjs', '../shared/../lib2/x.mjs')
    put(join(dir, 'tests', 'imp.test.mjs'), IMPORTS)
    commit(dir, 'detour inside')
    const here = await runRemote(dir, { args: ['imp.test'], env: { DVITEST_LOCAL: '1' } })
    const away = await runRemote(dir, { args: ['imp.test'] })
    expect(here.code, here.output).toBe(1)
    wentAway(away)
    expect(away.code).toBe(1)
    expect(away.json).toEqual(here.json)
  })

  it('CONTROL: a folder link `.agents/skills/land -> ../../.claude/skills/land`: the run goes, and the files arrive', async () => {
    const dir = freshRemote()
    put(join(dir, '.claude', 'skills', 'land', 'SKILL.md'), 'the skill\n')
    link(dir, '.agents/skills/land', '../../.claude/skills/land')
    put(
      join(dir, 'tests', 'skill.test.mjs'),
      `import { it, expect } from 'vitest'\nimport { readFileSync } from 'node:fs'\nit('reads the skill through the link', () => { expect(readFileSync('.agents/skills/land/SKILL.md', 'utf8')).toBe('the skill\\n') })\n`,
    )
    commit(dir, 'a folder link')
    const away = await runRemote(dir, { args: ['skill.test'] })
    wentAway(away)
    expect(away.code, away.output).toBe(0)
  })
})

describe('round 10, C: a link changed between the shape check and the stage', () => {
  const setup = () => {
    const top = tempDir()
    git(top, 'init', '-q')
    put(join(top, 'shared', 'x.mjs'), '')
    put(join(top, 'shared', 'y.mjs'), '')
    put(join(top, 'notes.txt'), 'n\n')
    link(top, 'lib/h.mjs', '../shared/x.mjs')
    git(top, 'add', '.')
    git(top, 'commit', '-qm', 'h')
    return top
  }

  it('a link rewritten after the check (to a text that leaves the tree): its staged path is named', () => {
    const top = setup()
    const list = listSend(top, null)
    const checked = sentLinks(top, list.files)
    expect(supportedShape(facts(top, list.files))).toBeNull()
    unlinkSync(join(top, 'lib', 'h.mjs'))
    symlinkSync('../../shared-x/x.mjs', join(top, 'lib', 'h.mjs'))
    const stage = tempDir()
    expect(linksMoved(checked, stage, stageSend(list, stage))).toEqual(['lib/h.mjs'])
  })

  it('a file made a link after the check: named', () => {
    const top = setup()
    const list = listSend(top, null)
    const checked = sentLinks(top, list.files)
    unlinkSync(join(top, 'notes.txt'))
    symlinkSync('/elsewhere', join(top, 'notes.txt'))
    const stage = tempDir()
    expect(linksMoved(checked, stage, stageSend(list, stage))).toEqual(['notes.txt'])
  })

  it('CONTROL: no change between: nothing is named', () => {
    const top = setup()
    const list = listSend(top, null)
    const checked = sentLinks(top, list.files)
    const stage = tempDir()
    expect(linksMoved(checked, stage, stageSend(list, stage))).toEqual([])
  })
})

describe("round 10, B: rtest's git view of the staged folder", () => {
  /** A tree whose root .gitignore ignores `*.snap` and a nested ignore file; that nested file (not
   *  sent: it is ignored) un-ignores a snapshot here, so the snapshot is sent. `plain`: no nested
   *  ignore file, and nothing ignored that is sent. */
  const run = async (variant: 'negated' | 'plain') => {
    const { rtestTransport } = await import('../src/remote/transports.js')
    const base = tempDir()
    const top = join(base, 'repo')
    mkdirSync(join(top, '__snapshots__'), { recursive: true })
    git(top, 'init', '-q')
    writeFileSync(join(top, 'notes.txt'), 'n\n')
    writeFileSync(join(top, '.gitignore'), variant === 'plain' ? 'x.log\n' : '*.snap\n__snapshots__/.gitignore\n')
    git(top, 'add', '.')
    git(top, 'commit', '-qm', 'h')
    if (variant === 'negated') writeFileSync(join(top, '__snapshots__', '.gitignore'), '!a.test.mjs.snap\n')
    writeFileSync(join(top, '__snapshots__', 'a.test.mjs.snap'), 'exports[`x 1`] = `"here"`;\n')
    writeFileSync(join(top, 'x.log'), 'ignored\n')
    const list = listSend(top, null)
    const stage = join(base, 'stage', 'repo')
    mkdirSync(stage, { recursive: true })
    const files = stageSend(list, stage)
    const home = tempDir()
    const rlog = join(home, 'rtest.log')
    let err = ''
    let code = -1
    await withFakeEnv({ FAKE_HOME: home, FAKE_RTEST_LOG: rlog }, async () => {
      const r = {
        target: { name: 'box', transport: 'rtest', host: 'h', ssh: [fakeSsh()], rtest: fakeRtest() },
        run: `${Date.now()}-1-${id()}`,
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
      } as unknown as TransportRun
      code = (await rtestTransport().run(r)).code
    })
    let log = ''
    try {
      log = readFileSync(rlog, 'utf8')
    } catch {
      // rtest was never called
    }
    return { files, err, code, log }
  }

  it('an ignored, unsent ignore file un-ignores a sent snapshot here: rtest is not called, the run moves on, the line names the file', async () => {
    const r = await run('negated')
    // the measure: the snapshot IS in the send list
    expect(r.files).toContain('__snapshots__/a.test.mjs.snap')
    expect(r.log).not.toMatch(/^ARGS=/m)
    expect(r.code).toBe(125)
    expect(r.err).toMatch(/dvitest: target not ready: rtest's git ignores a sent file in the staged copy .*__snapshots__\/a\.test\.mjs\.snap/)
  })

  it('CONTROL: plain ignores: rtest is called, and its git ignores nothing it is given', async () => {
    const r = await run('plain')
    expect(r.files).not.toContain('x.log')
    expect(r.log).toMatch(/^ARGS=/m)
    expect(r.log).toMatch(/^IGNORED=$/m)
    expect(r.err).not.toMatch(/rtest's git ignores/)
  })
})
