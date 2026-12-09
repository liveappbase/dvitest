// Pins that the package's entries "." (the plugin) and "./targets", and its `dvitest` command, LOAD
// where the native module `fs-native-extensions` cannot be resolved (a platform with no prebuild).
// The queue's kernel lock is its only user, and every path from these entries to it must be a
// dynamic import: a static chain makes the plugin throw at load. 0.2.3 had one (remote/run.ts
// imported queue/inflight.js, which imports the kernel lock).
//
// Each cell runs a child node whose loader hook throws for the specifier 'fs-native-extensions'
// with a marker of its own, as a missing addon does. An entry is imported by its PACKAGE SPECIFIER
// (`@liveapp/dvitest`, `@liveapp/dvitest/targets`), resolved by node through package.json
// "exports" (the child runs in the package, so the name refers to itself), as a consumer imports
// it; the child first checks that the specifier resolves to the file "exports" names. The command
// is the file package.json "bin" names, run as `dvitest targets` (no queue, no vitest run).
//
//   EXCLUDED: "./queue" is the queue itself; it exports the kernel lock, so it needs the addon.
//   CONTROL: "./queue" under the same hook FAILS with the hook's marker: the hook really blocks it.
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { cleanupFixtures, tempDir } from './support/fixture.js'

afterAll(cleanupFixtures)

const REPO = resolve(fileURLToPath(new URL('..', import.meta.url)))
const ADDON = 'fs-native-extensions'
const MARKER = 'DVITEST-NO-ADDON-HOOK'
const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as { name: string; exports: Record<string, { default: string }>; bin: Record<string, string> }

describe(`the plugin loads where ${ADDON} cannot be resolved`, () => {
  const dir = tempDir()
  writeFileSync(
    join(dir, 'hooks.mjs'),
    `export async function resolve(spec, ctx, next) {\n  if (spec === ${JSON.stringify(ADDON)}) { const e = new Error(\`${MARKER}: \${spec}\`); e.code = 'ERR_MODULE_NOT_FOUND'; throw e }\n  return next(spec, ctx)\n}\n`,
  )
  writeFileSync(join(dir, 'register.mjs'), "import { register } from 'node:module'\nregister('./hooks.mjs', import.meta.url)\n")
  const hook = ['--import', pathToFileURL(join(dir, 'register.mjs')).href]
  const env = { PATH: process.env.PATH, DVITEST_TARGETS_FILE: join(dir, 'none.json') }
  const load = (entry: string) => {
    const spec = entry === '.' ? pkg.name : `${pkg.name}/${entry.slice(2)}`
    const want = pathToFileURL(join(REPO, pkg.exports[entry]!.default)).href
    const code = [
      `const spec = ${JSON.stringify(spec)}`,
      `if (import.meta.resolve(spec) !== ${JSON.stringify(want)}) { console.error('resolved to ' + import.meta.resolve(spec)); process.exit(3) }`,
      `const m = await import(spec)`,
      `console.log(Object.keys(m).length > 0 ? 'loaded' : 'empty')`,
    ].join('\n')
    return spawnSync(process.execPath, [...hook, '--input-type=module', '-e', code], { encoding: 'utf8', cwd: REPO, env })
  }

  it('the package exports exactly ".", "./queue" and "./targets", and one command (a new one needs a cell here)', () => {
    expect(Object.keys(pkg.exports).sort()).toEqual(['.', './queue', './targets'])
    expect(Object.keys(pkg.bin)).toEqual(['dvitest'])
  })
  for (const entry of ['.', './targets']) {
    it(`"${entry}" imports with exit 0`, () => {
      const r = load(entry)
      expect(r.status, r.stderr).toBe(0)
      expect(r.stdout.trim()).toBe('loaded')
    })
  }
  it('the dvitest command runs (`dvitest targets`) with exit 0', () => {
    const r = spawnSync(process.execPath, [...hook, join(REPO, pkg.bin.dvitest!), 'targets'], { encoding: 'utf8', cwd: dir, env })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toContain('machine file:')
  })
  it(`CONTROL: "./queue" fails there with the hook's marker`, () => {
    const r = load('./queue')
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain(`${MARKER}: ${ADDON}`)
  })
})
