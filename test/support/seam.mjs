// A NEUTRAL fixture for the public seam `dvitest({ annotate, policy })`. It names nothing real:
// annotate adds three plain fields (DVT_ANNOTATE=clash: fields that clash with the queue's own), and the policy refuses a run that is not small, but only when
// DVT_POLICY says so. DVT_ANNOTATE=throw and DVT_POLICY=throw make each one throw.
export const seam = {
  annotate(specs, ctx) {
    if (process.env.DVT_ANNOTATE === 'throw') throw new TypeError('annotate failed')
    if (process.env.DVT_ANNOTATE === 'clash') return { origin: 'fixture', kind: 'not-mine', slot: 'not-mine', pid: -1 }
    return { origin: 'fixture', files: ctx.files, path: specs[0]?.moduleId ? 'seen' : 'none' }
  },
  policy(_specs, ctx) {
    if (process.env.DVT_POLICY === 'throw') throw new RangeError('policy failed')
    if (process.env.DVT_POLICY === 'refuse-big' && !ctx.small) return { refuse: 'a big run goes to CI' }
    return 'admit'
  },
}
