import { it } from 'vitest'

// Kills its own worker process. Only for forks runs: in a thread this would kill vitest.
it('crashes the worker', () => {
  process.kill(process.pid, 'SIGKILL')
})
