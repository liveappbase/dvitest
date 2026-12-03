// Pins THE SUPPORTED SHAPE (src/remote/shape.ts), the one check a remote run passes before anything
// is staged, packed, probed or pushed, item by item: each cell fails ONE item alone and must name
// that item; the control passes them all; with two failing, the first is named. And the two walls
// behind the history item: `historyProblem` names a shallow clone, a partial clone, a grafts file
// and replace refs (CONTROL: a plain repository has none), and in the store a merge base that is not
// an ancestor of the remote sha by real parents stops the send check with nothing scanned or kept
// (CONTROL: the real merge base goes); the remote ref's history packed into the store reads no
// grafts (a local commit a graft makes its parent is not packed). Whole runs of each class are in
// remote-round6.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { listSend, scanStaged, stageSend } from '../src/remote/sendcheck.js'
import { supportedShape, type ShapeFacts, type ShapeItem } from '../src/remote/shape.js'
import { fetchRemote, historyProblem, openStore, ownGit } from '../src/remote/store.js'
import { cleanupFixtures, tempDir } from './support/fixture.js'
import { freshRemote, git } from './support/remote.js'

afterAll(cleanupFixtures)

const ok: ShapeFacts = {
  history: null,
  nested: [],
  filters: [['big.bin', 'lfs']],
  top: '/w/top',
  specs: ['/w/top/tests/a.test.mjs', '/w/top/tests/a.test.mjs'],
  sent: ['tests/a.test.mjs', 'big.bin', 'vitest.config.mjs'],
  links: new Map(),
  configs: ['/w/top/vitest.config.mjs'],
  packages: [],
  declared: [],
  code: [],
  unlocked: [],
  ownAllowOnly: [],
  ssh: [['box', ['ssh', '-p', '2222', '-o', 'StrictHostKeyChecking=no']]],
  selection: null,
  folders: { content: ['/c/stage', '/c/history', '/c/known', '/tmp'], queue: '/q' },
}

describe('the supported shape, one item at a time', () => {
  it('CONTROL: a run that passes every item may go', () => {
    expect(supportedShape(ok)).toBeNull()
    expect(supportedShape({ ...ok, folders: { content: ok.folders.content, queue: null } })).toBeNull()
  })

  const alone: [string, Partial<ShapeFacts>, ShapeItem, RegExp][] = [
    ['(a) history: a shallow clone', { history: 'this checkout is a shallow clone: its history stops' }, 'history', /shallow/],
    ['(b) tree: a nested repository', { nested: ['vendor/lib'] }, 'tree', /vendor\/lib/],
    ['(b) tree: a filter attribute other than lfs', { filters: [['vault/k', 'crypt']] }, 'tree', /vault\/k \(filter=crypt\)/],
    ['(c) specs: a test file that is not sent', { specs: [...ok.specs, '/w/top/tests/x.local.test.mjs'] }, 'specs', /tests\/x\.local\.test\.mjs/],
    ['(c) specs: a test file outside the git work tree', { specs: [...ok.specs, '/w/other/z.test.mjs'] }, 'specs', /outside the git work tree/],
    ['(d) ssh: a word outside the allowlist', { ssh: [['box', ['ssh', '-S', '/tmp/ctl']]] }, 'ssh', /ssh word "-S"/],
    ['(g) allowOnly: a project sets its own', { ownAllowOnly: ['web'] }, 'allowOnly', /a project sets its own allowOnly \(web\)/],
    ['(e) selection: --changed', { selection: '--changed' }, 'selection', /--changed/],
    ['(e) selection: vitest related', { selection: '`vitest related`' }, 'selection', /vitest related/],
    ['(f) folders: the cache is the queue folder', { folders: { content: ['/q/stage', '/q/history', '/q/known', '/tmp'], queue: '/q' } }, 'folders', /DVITEST_QUEUE_DIR/],
    ['(f) folders: the temp folder is inside the queue folder', { folders: { content: ['/c/stage', '/c/history', '/c/known', '/q/tmp'], queue: '/q' } }, 'folders', /temp folder/],
  ]
  for (const [what, change, item, line] of alone) {
    it(`${what}: stays here, and the item is named`, () => {
      const f = supportedShape({ ...ok, ...change })
      expect(f?.item).toBe(item)
      expect(f?.line).toMatch(line)
      // the journal row holds no absolute path
      expect(f?.journal).not.toMatch(/(^|\s)\//)
    })
  }

  it('two items failing: the first one is named', () => {
    expect(supportedShape({ ...ok, selection: '--changed', history: 'this checkout is a shallow clone: x' })?.item).toBe('history')
    expect(supportedShape({ ...ok, selection: '--changed', ssh: [['box', ['ssh', '-M']]] })?.item).toBe('ssh')
  })

  it('a folder next to the queue folder is not inside it', () => {
    expect(supportedShape({ ...ok, folders: { content: ['/p/stage', '/p/history', '/p/known', '/p/tmp'], queue: '/p/queue' } })).toBeNull()
    expect(supportedShape({ ...ok, folders: { content: ['/p/queue-cache/stage'], queue: '/p/queue' } })).toBeNull()
  })
})

describe('the history item and the store guard behind it', () => {
  it('historyProblem: a grafts file, replace refs, a partial clone; CONTROL: a plain repository has none', () => {
    const plain = freshRemote()
    expect(historyProblem(plain)).toBeNull()
    const grafted = freshRemote()
    writeFileSync(join(grafted, '.git', 'info', 'grafts'), '')
    expect(historyProblem(grafted)).toMatch(/grafts/)
    const replaced = freshRemote()
    git(replaced, 'replace', 'HEAD', git(replaced, 'commit-tree', 'HEAD^{tree}', '-m', 'other').trim())
    expect(historyProblem(replaced)).toMatch(/replace refs/)
    const partial = freshRemote()
    git(partial, 'config', 'remote.origin.promisor', 'true')
    expect(historyProblem(partial)).toMatch(/partial clone/)
  })

  it('historyProblem: a shallow clone', () => {
    const src = freshRemote()
    writeFileSync(join(src, 'two.txt'), '2\n')
    git(src, 'add', 'two.txt')
    git(src, 'commit', '-qm', 'two')
    const dir = tempDir()
    git(dir, 'clone', '-q', '--depth', '1', `file://${src}`, '.')
    expect(historyProblem(dir)).toMatch(/shallow/)
  })

  /** origin/main = C1 on top of C0; HEAD = C2, a local commit on C0. */
  const forked = () => {
    const dir = freshRemote()
    const c0 = git(dir, 'rev-parse', 'HEAD').trim()
    const c1 = git(dir, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'remote').trim()
    git(dir, 'update-ref', 'refs/remotes/origin/main', c1)
    writeFileSync(join(dir, 'local.txt'), 'local\n')
    git(dir, 'add', 'local.txt')
    git(dir, 'commit', '-qm', 'local')
    return { dir, c0, c1, c2: git(dir, 'rev-parse', 'HEAD').trim() }
  }
  /** Every object of the store, loose or packed. */
  const objectsOf = (store: string) => ownGit(store, ['cat-file', '--batch-all-objects', '--batch-check=%(objectname)']).split('\n').filter(Boolean).sort()

  it('a merge base that is not an ancestor of the remote sha in the store: nothing scanned, no snapshot, nothing of the run kept', () => {
    const { dir, c1, c2 } = forked()
    const list = { ...listSend(dir, c1), base: c2 }
    const stage = tempDir()
    // the store as it is before the run: with the remote ref's history in it
    const cache = tempDir()
    const store = openStore(cache, dir)
    fetchRemote(store, dir, c1)
    const before = objectsOf(store)
    expect(before).toContain(c1)
    const set = scanStaged({ ...list, files: stageSend(list, stage), dir: stage }, cache)
    expect(set.ancestry).toMatch(/not an ancestor/)
    expect(set.snapshot).toBeNull()
    expect(set.scan).toEqual([])
    expect(set.store).toBe(store)
    // round 7: the store holds exactly what it held before
    expect(objectsOf(store)).toEqual(before)
  })

  it("the remote ref's history packed into the store reads no grafts: a local commit a graft makes its parent is not there; CONTROL: the remote commit is", () => {
    const { dir, c0, c1, c2 } = forked()
    writeFileSync(join(dir, '.git', 'info', 'grafts'), `${c1} ${c2}\n`)
    const store = openStore(tempDir(), dir)
    fetchRemote(store, dir, c1)
    const has = (sha: string) => {
      try {
        ownGit(store, ['cat-file', '-e', sha])
        return true
      } catch {
        return false
      }
    }
    expect(has(c1)).toBe(true)
    expect(has(c0)).toBe(true)
    expect(has(c2)).toBe(false)
  })

  it('CONTROL: the real merge base goes', () => {
    const { dir, c0, c1 } = forked()
    const list = listSend(dir, c1)
    expect(list.base).toBe(c0)
    const stage = tempDir()
    const set = scanStaged({ ...list, files: stageSend(list, stage), dir: stage }, tempDir())
    expect(set.ancestry).toBeNull()
    expect(set.snapshot).not.toBeNull()
  })
})
