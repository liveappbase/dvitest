// dvitest's admit() in its own process: `node waiter.mjs DIR BUDGET SMALL MAXWAITMS LABEL`.
// It prints each queue line, then "admitted SLOT INDEX" once it has a slot, and holds it until
// it is killed.
const { admit } = await import('../../dist/src/queue/index.js')
const [dir, budget, small, maxWaitMs, label] = process.argv.slice(2)
const a = await admit({
  dir,
  budget: Number(budget),
  small: small === 'small',
  maxWaitMs: Number(maxWaitMs),
  heartbeatMs: 60_000,
  pollMs: 50,
  label: label ?? 'waiter',
  onLine: (l) => process.stdout.write(`${l}\n`),
})
process.stdout.write(`admitted ${a.slot} ${a.index}\n`)
setInterval(() => {}, 1000)
