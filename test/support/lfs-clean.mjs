// A CLEAN FILTER THAT WRITES A REAL GIT LFS POINTER (spec v1) for what it reads, as `git lfs clean`
// does: `version`, `oid sha256:<sha256 of the bytes>`, `size`. It stores no object and needs no
// network: the cells use it in place of git-lfs.
import { createHash } from 'node:crypto'

const parts = []
for await (const c of process.stdin) parts.push(c)
const bytes = Buffer.concat(parts)
process.stdout.write(`version https://git-lfs.github.com/spec/v1\noid sha256:${createHash('sha256').update(bytes).digest('hex')}\nsize ${bytes.length}\n`)
