// A queue contender in its own process: `node holder.mjs IMPL DIR BUDGET [FROM] [FAST] [LABEL]`.
// IMPL is `dvitest` (dvitest's own queue code) or `other` (the fixture copy of another project's
// queue code). It tries once, prints one JSON line, {"held":true,"index":N,"pid":P} or
// {"held":false}, and then stays alive (holding what it took) until it is killed.
const [impl, dir, budget, from, fast, label] = process.argv.slice(2)
const mod = impl === 'other'
  ? await import('../fixtures/compat/other-queue.mjs')
  : await import('../../dist/src/queue/index.js')
const slot = mod.acquireSlot(dir, {
  budget: Number(budget),
  ...(from !== undefined && from !== '-' ? { from: Number(from) } : {}),
  ...(fast === 'fast' ? { fast: true } : {}),
  label: label ?? `${impl} holder`,
})
process.stdout.write(`${JSON.stringify(slot && !slot.bypassed ? { held: true, index: slot.index, name: slot.name ?? null, pid: process.pid } : { held: false, bypassed: slot?.bypassed === true })}\n`)
setInterval(() => {}, 1000)
