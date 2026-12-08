// League of Tokens for macOS, Windows and Linux. It runs the Orca plugin's worker (build/worker.cjs) in a
// utility process (app/worker-host.cjs) and shows the plugin's panel in a window that opens from the
// menu bar (macOS) or the system tray (Windows, Linux).
const { app, BrowserWindow, Menu, Notification, Tray, ipcMain, nativeImage, nativeTheme, net, protocol, safeStorage, screen, shell, utilityProcess } = require('electron')
const { autoUpdater } = require('electron-updater')
const { execFile } = require('node:child_process')
const { existsSync } = require('node:fs')
const { mkdir, readFile, rename, rm, writeFile } = require('node:fs/promises')
const { dirname, join } = require('node:path')
const { pathToFileURL } = require('node:url')

const BUILD = join(__dirname, '..', 'build')
/** Where the AI tools keep their logs when moved from the default; people set these in their shell profile. */
const LOG_PLACES = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GEMINI_CLI_HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME']
/** The worker's environment: the app's own, plus LOG_PLACES from the login shell (filled in at start). */
let workerEnv = process.env
/** The window's first size; dragging its edges changes it, and the size it had when it last hid is kept. */
const WINDOW_WIDTH = 400
const WINDOW_HEIGHT = 640
const MIN_WIDTH = 360
const MAX_WIDTH = 720
const MIN_HEIGHT = 480
const WINDOW_SIZE_KEY = 'window-size'
const IS_MAC = process.platform === 'darwin'
const IS_LINUX = process.platform === 'linux'
/** Electron's login items cover macOS and Windows; Linux desktops start what ~/.config/autostart lists. */
const AUTOSTART_FILE = join(app.getPath('home'), '.config', 'autostart', 'league-of-tokens.desktop')
const UPDATE_CHECK_MS = 6 * 60 * 60 * 1000
/** Opening the window checks for an update too, at most this often. */
const OPEN_CHECK_MS = 15 * 60 * 1000
/** The ranking server, which says which app versions should update now (GET /v1/updates). */
const API_ORIGIN = 'https://herdr-rank-api.kohanacloud.com'

protocol.registerSchemesAsPrivileged([{ scheme: 'atr', privileges: { standard: true, secure: true, supportFetchAPI: true } }])

/** One JSON file per store, written whole through a temporary file. */
function jsonStore(file) {
  let cache = null
  const load = async () => (cache ??= JSON.parse(await readFile(file, 'utf8').catch(() => '{}')))
  const save = async () => {
    await mkdir(app.getPath('userData'), { recursive: true })
    await writeFile(file + '.tmp', JSON.stringify(cache), { mode: 0o600 })
    await rename(file + '.tmp', file)
  }
  return {
    get: async (key) => (await load())[key] ?? null,
    set: async (key, value) => { (await load())[key] = value; await save() },
    delete: async (key) => { delete (await load())[key]; await save() }
  }
}

const storage = jsonStore(join(app.getPath('userData'), 'storage.json'))
const secretFile = jsonStore(join(app.getPath('userData'), 'secrets.json'))
/**
 * Secrets are encrypted with the OS key store (Keychain, DPAPI) before they reach the disk. One the OS key can no
 * longer decrypt (its key was reset, as can happen on Windows) is dropped, so the app goes on signed out instead of
 * failing every request; signing in again stores a new one.
 */
const secrets = {
  get: async (key) => {
    const stored = await secretFile.get(key)
    if (stored === null) return null
    try {
      return safeStorage.decryptString(Buffer.from(stored, 'base64'))
    } catch (failure) {
      console.warn('Dropping secret "' + key + '" that cannot be decrypted: ' + failure.message)
      await secretFile.delete(key)
      return null
    }
  },
  set: (key, value) => secretFile.set(key, safeStorage.encryptString(value).toString('base64')),
  delete: (key) => secretFile.delete(key)
}

let tray = null
/** The status bar text; Linux trays show no tooltip, so it heads the tray menu there. */
let trayText = null
let popup = null
/** The version a downloaded update brings, once it is ready to install. */
let updateReady = null
/** Whether the server asks this version to update now, and to install it by itself while the window is closed. */
let updateRequired = false
let updateForced = false
let checkForUpdate = null
let lastUpdateCheck = 0
let worker = null
let quitting = false
/** Panel requests sent to the worker, by id, until it replies. */
const requests = new Map()
let nextRequest = 0

/** What the worker asks of the main process: its storage and secrets, and Orca's host calls. */
const ASKS = {
  'storage.get': (key) => storage.get(key),
  'storage.set': (key, value) => storage.set(key, value),
  'storage.delete': (key) => storage.delete(key),
  'secrets.get': (key) => secrets.get(key),
  'secrets.set': (key, value) => secrets.set(key, value),
  'secrets.delete': (key) => secrets.delete(key),
  'host.statusBar.update': (params) => updateTray(params),
  'host.notifications.show': (params) => { new Notification({ title: params.title, body: params.body }).show() }
}

function startWorker() {
  worker = utilityProcess.fork(join(__dirname, 'worker-host.cjs'), [], { serviceName: 'League of Tokens worker', env: workerEnv })
  worker.on('message', async (message) => {
    if (message.type === 'event') return popup?.webContents.send('plugin-event', message.event, message.payload)
    if (message.type === 'reply') {
      const request = requests.get(message.id)
      requests.delete(message.id)
      return message.error ? request?.reject(new Error(message.error)) : request?.resolve(message.value)
    }
    // An ask: other host calls (showing the panel) mean nothing here and answer null.
    try {
      const value = await (ASKS[message.method] ?? (() => null))(...message.args)
      worker.postMessage({ type: 'answer', id: message.id, value: value ?? null })
    } catch (failure) {
      worker.postMessage({ type: 'answer', id: message.id, error: failure.message })
    }
  })
  // A crashed worker starts again; pending requests fail.
  worker.on('exit', () => {
    for (const request of requests.values()) request.reject(new Error('The worker stopped.'))
    requests.clear()
    if (!quitting) setTimeout(startWorker, 2000)
  })
}

/** A panel request, answered by the worker's handler of that name. */
function requestWorker(name, input) {
  const id = ++nextRequest
  worker.postMessage({ type: 'request', id, name, input })
  return new Promise((resolve, reject) => requests.set(id, { resolve, reject }))
}

/** The worker's status bar item becomes the menu bar text (macOS), the tray tooltip, and the first tray menu line (Linux). */
function updateTray({ text, tooltip }) {
  if (!tray) return
  if (IS_MAC && text !== undefined) tray.setTitle(' ' + text, { fontType: 'monospacedDigit' })
  if (tooltip !== undefined) tray.setToolTip(tooltip)
  if (IS_LINUX && text !== undefined) {
    trayText = text
    tray.setContextMenu(trayMenu())
  }
}

ipcMain.handle('plugin-request', (_event, name, input) => requestWorker(name, input))
ipcMain.handle('storage', (_event, method, key, value) => storage[method](key, value))
ipcMain.handle('open-external', (_event, url) => (/^https?:\/\//.test(url) ? shell.openExternal(url) : undefined))
ipcMain.handle('app-update', (_event, method) => (method === 'restart' && updateReady ? autoUpdater.quitAndInstall(true, true) : appUpdate()))

async function panelPage() {
  const html = await readFile(join(BUILD, 'panel', 'index.html'), 'utf8')
  const page = html.replace('<head>', '<head><link rel="stylesheet" href="/theme.css" /><script src="/theme.js"></script>')
  return new Response(page, { headers: { 'content-type': 'text/html; charset=utf-8' } })
}

function createPopup([width, height]) {
  popup = new BrowserWindow({
    width,
    height,
    minWidth: MIN_WIDTH,
    maxWidth: MAX_WIDTH,
    minHeight: MIN_HEIGHT,
    show: false,
    frame: false,
    resizable: true,
    movable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#18181b' : '#f4f5f6',
    webPreferences: { preload: join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true }
  })
  popup.loadURL('atr://app/panel/index.html')
  // A popover: it goes away when you click elsewhere.
  popup.on('blur', () => popup.hide())
  popup.on('hide', () => {
    void storage.set(WINDOW_SIZE_KEY, popup.getSize())
    installIfForced()
  })
}

/**
 * Opens the window under the menu bar icon (macOS) or above the tray icon (Windows), kept on screen.
 * Linux trays do not say where their icon is, so there it opens at the top right of the screen with the pointer.
 */
function togglePopup() {
  if (popup.isVisible()) return popup.hide()
  const icon = tray.getBounds()
  const knowsIcon = icon.width > 0
  const area = screen.getDisplayNearestPoint(knowsIcon ? { x: icon.x, y: icon.y } : screen.getCursorScreenPoint()).workArea
  // A window made taller than this screen is shortened to fit it.
  const [width] = popup.getSize()
  const height = Math.min(popup.getSize()[1], area.height - 8)
  popup.setSize(width, height, false)
  let x = area.x + area.width
  let y = area.y
  if (knowsIcon) {
    x = Math.round(icon.x + icon.width / 2 - width / 2)
    y = IS_MAC ? icon.y + icon.height + 4 : icon.y - height - 4
  }
  x = Math.min(Math.max(x, area.x + 4), area.x + area.width - width - 4)
  y = Math.min(Math.max(y, area.y + 4), area.y + area.height - height - 4)
  popup.setPosition(x, y, false)
  popup.show()
  popup.focus()
  void requestWorker('overview.refresh').catch(() => undefined)
  if (checkForUpdate && Date.now() - lastUpdateCheck > OPEN_CHECK_MS) checkForUpdate()
}

function opensAtLogin() {
  return IS_LINUX ? existsSync(AUTOSTART_FILE) : app.getLoginItemSettings().openAtLogin
}

async function setOpenAtLogin(on) {
  if (!IS_LINUX) return app.setLoginItemSettings({ openAtLogin: on })
  if (!on) return rm(AUTOSTART_FILE, { force: true })
  await mkdir(dirname(AUTOSTART_FILE), { recursive: true })
  // An AppImage runs from a temporary mount, so autostart names the AppImage file itself.
  const command = process.env.APPIMAGE ?? process.execPath
  await writeFile(AUTOSTART_FILE, '[Desktop Entry]\nType=Application\nName=League of Tokens\nExec="' + command + '"\n')
}

function trayMenu() {
  return Menu.buildFromTemplate([
    ...(trayText ? [{ label: trayText, enabled: false }, { type: 'separator' }] : []),
    ...(updateReady ? [{ label: 'Restart to update to ' + updateReady, click: () => autoUpdater.quitAndInstall() }, { type: 'separator' }] : []),
    { label: 'Open League of Tokens', click: togglePopup },
    { label: 'Refresh usage', click: () => void requestWorker('overview.refresh').catch(() => undefined) },
    { label: 'Reset window size', click: () => popup.setSize(WINDOW_WIDTH, WINDOW_HEIGHT) },
    { type: 'separator' },
    { label: 'Open at login', type: 'checkbox', checked: opensAtLogin(), click: (item) => void setOpenAtLogin(item.checked) },
    { label: 'Quit', role: 'quit' }
  ])
}

function createTray() {
  // The app logo in colour; tray@2x.png is picked on Retina and high-DPI screens.
  const image = nativeImage.createFromPath(join(__dirname, 'tray.png'))
  tray = new Tray(image)
  tray.setToolTip('League of Tokens')
  tray.on('click', togglePopup)
  tray.on('right-click', () => tray.popUpContextMenu(trayMenu()))
  // Most Linux trays (AppIndicator) send no clicks and open the menu set here instead.
  if (IS_LINUX) tray.setContextMenu(trayMenu())
}

/**
 * Looks for a newer release on GitHub at start and every 6 hours and downloads it in the background.
 * It installs when the app quits, or at once from the tray menu. The .deb on Linux asks for the password to install.
 */
/** -1, 0 or 1 as version a ("x.y.z") is older than, the same as or newer than b. */
function compareVersions(a, b) {
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  for (let index = 0; index < 3; index++) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1
  }
  return 0
}

/** The downloaded update the panel shows, with a restart button, or null. */
const appUpdate = () => (updateReady ? { version: updateReady, required: updateRequired } : null)

/** A forced update installs once it is downloaded and the window is closed, so it never interrupts someone using it. */
function installIfForced() {
  if (updateReady && updateForced && !popup.isVisible()) autoUpdater.quitAndInstall(true, true)
}

/** Asks the server whether this version should update now; an older server or a failed ask changes nothing. */
async function loadUpdateRule() {
  const response = await net.fetch(API_ORIGIN + '/v1/updates').catch(() => null)
  const rule = response?.ok ? await response.json().catch(() => null) : null
  const minimum = rule?.app?.minimum
  if (!rule) return
  updateRequired = Boolean(minimum && compareVersions(app.getVersion(), minimum) < 0)
  updateForced = updateRequired && rule.app.force === true
}

/**
 * Looks for a newer release on GitHub at start, every 6 hours and when the window opens (at most every 15 minutes),
 * and downloads it in the background. It installs when the app quits, from Restart now in the panel or the tray
 * menu, or by itself when the server forces it. The .deb on Linux asks for the password to install.
 */
function startUpdates() {
  if (!app.isPackaged) return
  autoUpdater.on('update-downloaded', ({ version }) => {
    updateReady = version
    if (IS_LINUX) tray.setContextMenu(trayMenu())
    popup?.webContents.send('plugin-event', 'app.update', appUpdate())
    new Notification({
      title: 'League of Tokens ' + version + ' is ready',
      body: 'It installs when you quit. To install it now, choose Restart now in the window or Restart to update in the tray menu.'
    }).show()
    installIfForced()
  })
  // A failed check (offline, or a release still being uploaded) is tried again at the next one.
  autoUpdater.on('error', () => undefined)
  checkForUpdate = async () => {
    lastUpdateCheck = Date.now()
    await loadUpdateRule()
    popup?.webContents.send('plugin-event', 'app.update', appUpdate())
    await autoUpdater.checkForUpdates().catch(() => undefined)
  }
  void checkForUpdate()
  setInterval(() => void checkForUpdate(), UPDATE_CHECK_MS)
}

if (!app.requestSingleInstanceLock()) app.quit()

/**
 * An app opened from the Dock, Finder or a desktop menu does not see variables set in a shell profile, so the
 * log places come from the user's login shell, read once. Windows apps get the user's variables already.
 */
function shellLogPlaces() {
  if (process.platform === 'win32' || !process.env.SHELL) return Promise.resolve({})
  const script = LOG_PLACES.map((name) => 'printf "%s=%s\\0" ' + name + ' "$' + name + '"').join('; ')
  return new Promise((resolve) => {
    execFile(process.env.SHELL, ['-ilc', script], { timeout: 5000, encoding: 'utf8' }, (error, stdout) => {
      if (error) return resolve({})
      const found = {}
      for (const pair of stdout.split('\0')) {
        const [name, value] = [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]
        if (LOG_PLACES.includes(name) && value && !process.env[name]) found[name] = value
      }
      resolve(found)
    })
  })
}

app.whenReady().then(async () => {
  if (IS_MAC) app.dock.hide()
  protocol.handle('atr', (request) => {
    const path = decodeURIComponent(new URL(request.url).pathname)
    // The panel page gets the desktop theme in front of the plugin's own stylesheet.
    if (path === '/panel/index.html') return panelPage()
    if (path === '/theme.css' || path === '/theme.js') return net.fetch(pathToFileURL(join(__dirname, path.slice(1))).toString())
    return net.fetch(pathToFileURL(join(BUILD, path)).toString())
  })
  createTray()
  createPopup((await storage.get(WINDOW_SIZE_KEY)) ?? [WINDOW_WIDTH, WINDOW_HEIGHT])
  workerEnv = { ...process.env, ...(await shellLogPlaces()) }
  startWorker()
  startUpdates()
})

app.on('before-quit', () => { quitting = true })
// Opening the app again (Finder, Start menu) shows the window; the app has to take focus first or it hides at once.
app.on('second-instance', () => {
  if (!tray) return
  app.focus({ steal: true })
  if (!popup.isVisible()) togglePopup()
})
// The app lives in the menu bar; closing its window does not quit it.
app.on('window-all-closed', (event) => event.preventDefault())
