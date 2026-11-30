// A NEUTRAL fixture for the public seam `dvitest({ annotate, policy })`. It names nothing real:
// annotate adds three plain fields (DVT_ANNOTATE=clash: fields that clash with the queue's own), and the policy refuses a run that is not small, but only when
// DVT_POLICY says so (`refuse-all` refuses every run). DVT_ANNOTATE=throw and DVT_POLICY=throw make each one throw.
// DVT_POLICY=refuse-remote refuses a run that would go to a target (ctx.target); DVT_POLICY_REFUSE=t1,t2
// refuses a run that would go to one of the targets it names.
// DVT_POLICY_LOG=<file> appends one line per policy call (`call`, the file count, and the target when
// the run would go to one): a counting
// fake, so a cell can tell how often the policy ran. DVT_POLICY_DELAY_MS=<ms> makes the policy
// answer that much later (a slow policy).
import { appendFileSync } from 'node:fs'
export const seam = {
  annotate(specs, ctx) {
    if (process.env.DVT_ANNOTATE === 'throw') throw new TypeError('annotate failed')
    if (process.env.DVT_ANNOTATE === 'clash') return { origin: 'fixture', kind: 'not-mine', slot: 'not-mine', pid: -1 }
    return { origin: 'fixture', files: ctx.files, path: specs[0]?.moduleId ? 'seen' : 'none' }
  },
  async policy(_specs, ctx) {
    if (process.env.DVT_POLICY_LOG) appendFileSync(process.env.DVT_POLICY_LOG, `call ${ctx.files}${ctx.target ? ` ${ctx.target}` : ''}\n`)
    const delay = Number(process.env.DVT_POLICY_DELAY_MS ?? 0)
    if (delay > 0) await new Promise((r) => setTimeout(r, delay))
    if (process.env.DVT_POLICY === 'throw') throw new RangeError('policy failed')
    if (process.env.DVT_POLICY === 'refuse-big' && !ctx.small) return { refuse: 'a big run goes to CI' }
    if (process.env.DVT_POLICY === 'refuse-all') return { refuse: 'every run goes to CI' }
    if (process.env.DVT_POLICY === 'refuse-remote' && ctx.target) return { refuse: `no run goes to ${ctx.target}` }
    if (ctx.target && (process.env.DVT_POLICY_REFUSE ?? '').split(',').includes(ctx.target)) return { refuse: `no run goes to ${ctx.target}` }
    return 'admit'
  },
}
