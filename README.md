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

`dvitest run` takes the same options as `vitest run`. The inner worker is the one you ask for
with `--pool forks|threads`, else the pool your config sets, else `forks`.

## Known differences from the default pool

- Tests, reporters and blob reports see the pool name `dvitest` (for example `file.pool`), not
  `forks` or `threads`.
- The default reporter's performance hints for `forks` and `threads` do not show.
- A worker error says `Worker dvitest emitted error`.
- `dvitest run` reads your config one extra time to find its pool, before the run starts.
- `dvitest run` does not change a project that sets its own `pool`.

## Not supported

- `vmForks` and `vmThreads`: vitest's runtime changes its behaviour for these by the pool name,
  so `dvitest({ worker: 'vmForks' })` throws. Use `pool: 'vmForks'` without dvitest.
- A custom pool other than dvitest: `dvitest run` refuses a config that sets one.

## Recursion marker

In a process with `DVITEST_CHILD=1`, `dvitest()` returns the plain built-in pool name (`'forks'`
or `'threads'`), so a vitest process that dvitest starts never loads dvitest again.

## Licence

MIT
