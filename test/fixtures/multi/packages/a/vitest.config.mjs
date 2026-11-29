import { defineProject } from 'vitest/config'

export default defineProject({
  test: { name: 'a', setupFiles: ['../../setup-file.mjs'] },
})
