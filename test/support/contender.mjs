// One of N barrier-synchronised contenders: `node contender.mjs IMPL DIR BUDGET`. It prints
// "ready", reads a start time (epoch ms) from stdin, spins until that time, tries for a slot
// ONCE and prints "won" or "lost". A winner stays alive, holding its slot, until it is killed.
const [impl, dir, budget] = process.argv.slice(2)
const mod = impl === 'other'
  ? await import('../fixtures/compat/other-queue.mjs')
  : await import('../../dist/src/queue/index.js')
process.stdout.write('ready\n')
let buf = ''
process.stdin.on('data', (d) => {
  buf += d
  if (!buf.includes('\n')) return
  const at = Number(buf.trim())
  while (Date.now() < at) { /* the barrier */ }
  const slot = mod.acquireSlot(dir, { budget: Number(budget), label: 'contender' })
  process.stdout.write(slot && !slot.bypassed ? 'won\n' : 'lost\n')
  setInterval(() => {}, 1000)
})
