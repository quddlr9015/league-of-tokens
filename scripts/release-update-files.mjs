// Writes a release's update files from its downloaded files (node scripts/release-update-files.mjs <version> <folder>):
// latest.json, which this app's updater reads, and latest-mac.yml, latest.yml and latest-linux*.yml, which the Electron
// versions (1.6.1 and before) read, so that they update themselves to this app.
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const [version, folder] = process.argv.slice(2)
const fileName = (suffix) => 'League-of-Tokens-' + version + '-' + suffix
const downloadUrl = (file) => 'https://github.com/quddlr9015/league-of-tokens/releases/download/v' + version + '/' + file
const publishedAt = new Date().toISOString()

/** The updater's platforms and the file each installs. A .deb install updates from a .deb. */
const UPDATER_FILES = {
  'darwin-aarch64': 'mac-arm64.app.tar.gz',
  'darwin-x86_64': 'mac-x64.app.tar.gz',
  'windows-x86_64': 'win-x64.exe',
  'windows-aarch64': 'win-arm64.exe',
  'linux-x86_64': 'linux-x86_64.AppImage',
  'linux-aarch64': 'linux-arm64.AppImage',
  'linux-x86_64-deb': 'linux-amd64.deb',
  'linux-aarch64-deb': 'linux-arm64.deb'
}
const platforms = {}
for (const [platform, suffix] of Object.entries(UPDATER_FILES)) {
  const file = fileName(suffix)
  platforms[platform] = { signature: (await readFile(join(folder, file + '.sig'), 'utf8')).trim(), url: downloadUrl(file) }
}
const manifest = { version, notes: 'League of Tokens ' + version, pub_date: publishedAt, platforms }
await writeFile(join(folder, 'latest.json'), JSON.stringify(manifest, null, 2) + '\n')

/**
 * The files an Electron version updates from. electron-updater picks the Mac ZIP for its processor by name and the
 * first file otherwise, so Windows on ARM moves to the x64 build, which runs there too.
 */
const ELECTRON_FILES = {
  'latest-mac.yml': ['mac-arm64.zip', 'mac-x64.zip'],
  'latest.yml': ['win-x64.exe'],
  'latest-linux.yml': ['linux-x86_64.AppImage', 'linux-amd64.deb'],
  'latest-linux-arm64.yml': ['linux-arm64.AppImage', 'linux-arm64.deb']
}
for (const [updateFile, suffixes] of Object.entries(ELECTRON_FILES)) {
  const entries = []
  for (const suffix of suffixes) {
    const bytes = await readFile(join(folder, fileName(suffix)))
    entries.push({ url: fileName(suffix), sha512: createHash('sha512').update(bytes).digest('base64'), size: bytes.length })
  }
  const lines = ['version: ' + version, 'files:']
  for (const entry of entries) lines.push('  - url: ' + entry.url, '    sha512: ' + entry.sha512, '    size: ' + entry.size)
  lines.push('path: ' + entries[0].url, 'sha512: ' + entries[0].sha512, "releaseDate: '" + publishedAt + "'")
  await writeFile(join(folder, updateFile), lines.join('\n') + '\n')
}
