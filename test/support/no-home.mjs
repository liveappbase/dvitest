// Preloaded (NODE_OPTIONS=--import) into a fixture run: the process has no HOME and os.homedir()
// throws, as for a uid with no passwd entry (ERR_SYSTEM_ERROR, uv_os_homedir ENOENT). The named
// ESM export is synced, so `import { homedir } from 'node:os'` throws too.
import os from 'node:os'
import { syncBuiltinESMExports } from 'node:module'

delete process.env.HOME
os.homedir = () => {
  throw Object.assign(new Error('A system error occurred: uv_os_homedir returned ENOENT (no such file or directory)'), { code: 'ERR_SYSTEM_ERROR' })
}
syncBuiltinESMExports()
