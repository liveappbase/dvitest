# dvitest

A drop-in pool for [vitest](https://vitest.dev) 5.

Status: early. This version is a pass-through: it hands every test file to vitest's own `forks`
or `threads` worker, so results are the same as with vitest's default pool. A run queue, a
fast lane, remote runs and split runs are planned; none of them is in this version yet. Nothing
is published to npm yet.

## Install

```sh
npm install --save-dev dvitest
```

Needs vitest `~5.1` and Node.js `^22.12.0 || ^24 || >=26` (the same as vitest 5).

## Use

Add one line to your vitest config:

```js
// vitest.config.mjs
import { defineConfig } from 'vitest/config'
import { dvitest } from 'dvitest'

export default defineConfig({
  test: {
    pool: dvitest(),
  },
})
```

The config line must be `pool: dvitest()`. vitest refuses a pool given as the string
`'dvitest'`.

To use vitest's `threads` worker instead of `forks`:

```js
pool: dvitest({ worker: 'threads' }),
```

Or leave the config as it is and run:

```sh
npx dvitest run [vitest options] [filters]
```

`dvitest run` takes the same options as `vitest run`, and refuses an unknown option as
`vitest run` does. It runs every project in dvitest, also a project with its own config file.
The inner worker of each project is the one `vitest run` with the same arguments would use:
`--pool forks|threads` if you give it, else the pool that project sets, else `forks`. A project
that already sets `pool: dvitest()` keeps its own dvitest pool.

## Known differences from the default pool

- Tests, reporters and blob reports see the pool name `dvitest` (for example `file.pool`), not
  `forks` or `threads`.
- The default reporter's performance hints for `forks` and `threads` do not show.
- A worker error says `Worker dvitest emitted error`.
- Without `--pool`, `dvitest run` resolves your config one extra time before the run starts,
  to find the pool of each project. So the config files, and the `config` and
  `configResolved` hooks of your plugins, run twice.

## Not supported

- `vmForks` and `vmThreads`: vitest's runtime changes its behaviour for these by the pool name,
  so `dvitest({ worker: 'vmForks' })` throws. Use `pool: 'vmForks'` without dvitest.
- A custom pool other than dvitest: `dvitest run` refuses a config or project that sets one.
- A project that a plugin adds during the run (`injectTestProjects`): without `--pool`,
  `dvitest run` does not know its pool, so that project's files fail with a message that
  names the project. Give `--pool`, or set `pool: dvitest()` in the config.

## Recursion marker

In a process with `DVITEST_CHILD=1`, `dvitest()` returns the plain built-in pool name (`'forks'`
or `'threads'`), so a vitest process that dvitest starts never loads dvitest again.

## Licence

MIT
