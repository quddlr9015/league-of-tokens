// Builds the window's page: the panel (panel/) copied to build/panel, with the desktop theme and the bridge that
// gives it the `orca` object (app/theme.css, app/theme.js, app/bridge.js) loaded before its own files.
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(dirname(fileURLToPath(import.meta.url)))
const out = join(here, 'build', 'panel')

await rm(join(here, 'build'), { recursive: true, force: true })
await mkdir(out, { recursive: true })
await cp(join(here, 'panel'), out, { recursive: true })
for (const file of ['theme.css', 'theme.js', 'bridge.js']) await cp(join(here, 'app', file), join(out, file))
const page = await readFile(join(out, 'index.html'), 'utf8')
const head = '<head><link rel="stylesheet" href="theme.css" /><script src="theme.js"></script><script src="bridge.js"></script>'
await writeFile(join(out, 'index.html'), page.replace('<head>', head))
