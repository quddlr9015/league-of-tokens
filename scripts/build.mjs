// Builds the app: the worker (src/worker.ts, which reads the AI tools' logs and talks to the server) becomes
// build/worker.cjs, and the panel is copied to build/panel.
import { build } from 'esbuild'
import { cp, mkdir, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(dirname(fileURLToPath(import.meta.url)))
const out = join(here, 'build')

await rm(out, { recursive: true, force: true })
await mkdir(out, { recursive: true })
await build({
  entryPoints: [join(here, 'src', 'worker.ts')],
  outfile: join(out, 'worker.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  logLevel: 'warning'
})
await cp(join(here, 'panel'), join(out, 'panel'), { recursive: true })
