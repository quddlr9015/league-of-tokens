// Builds the app from the Orca plugin (next to this folder, or where PLUGIN_DIR says): the plugin's
// worker becomes build/worker.cjs and its panel is copied to build/panel, so both share one codebase.
import { build } from 'esbuild'
import { cp, mkdir, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(dirname(fileURLToPath(import.meta.url)))
const plugin = process.env.PLUGIN_DIR ?? join(here, '..', 'ai-token-ranking')
const out = join(here, 'build')

await rm(out, { recursive: true, force: true })
await mkdir(out, { recursive: true })
await build({
  entryPoints: [join(plugin, 'src', 'worker.ts')],
  outfile: join(out, 'worker.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  logLevel: 'warning'
})
await cp(join(plugin, 'panel'), join(out, 'panel'), { recursive: true })
await cp(join(plugin, 'assets', 'icon.png'), join(out, 'icon.png'))
console.log('built from', plugin)
