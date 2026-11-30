// Two runs of ONE vitest start through the public API, as the UI's rerun button makes them:
// `node api-rerun.mjs ROOT`. It runs the files of two/ (a small run), and while that run runs it
// calls vitest.rerunTestSpecifications with every file. Then it prints one line,
// `RESULT {"first":[...],"second":{...}}`: the unhandled error messages of each run (or what the
// second one threw), and how many test modules the second one ran.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createVitest } from 'vitest/node'

const [root] = process.argv.slice(2)
const messages = (errors) => errors.map((e) => String(e?.message ?? e))
const vitest = await createVitest('test', { root, config: join(root, 'vitest.config.mjs'), watch: false, reporters: ['default'] })
const all = await vitest.globTestSpecifications()
// start() also tells the reporters about the vitest (onInit), as the CLI does
const first = vitest.start(['two/'])
const started = process.env.DVT_STARTED
while (!(existsSync(started) && readFileSync(started, 'utf8').length > 0)) await new Promise((r) => setTimeout(r, 20))
const second = vitest.rerunTestSpecifications(all, true).then(
  (r) => ({ errors: messages(r.unhandledErrors), modules: r.testModules.length }),
  (e) => ({ thrown: String(e?.message ?? e) }),
)
const a = await first
const b = await second
process.stdout.write(`RESULT ${JSON.stringify({ first: messages(a.unhandledErrors), second: b })}\n`)
await vitest.close()
