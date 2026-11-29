// `dvitest run` with the pool wrapped by the witness, so a cell can count createPoolWorker
// calls. Everything else is the shipped CLI.
import { runCli } from '../../dist/src/cli.js'
import { dvitest } from '../../dist/src/index.js'
import { wrap } from './witness.mjs'

await runCli(process.argv.slice(2), { pool: (opts) => wrap(dvitest(opts)) })
