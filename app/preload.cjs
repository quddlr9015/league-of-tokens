// The `orca` object the plugin's panel expects, backed by the main process.
const { contextBridge, ipcRenderer } = require('electron')

const listeners = new Map()
ipcRenderer.on('plugin-event', (_event, name, payload) => {
  for (const listener of listeners.get(name) ?? []) listener(payload)
})

contextBridge.exposeInMainWorld('orca', {
  locale: navigator.language,
  storage: {
    get: (key) => ipcRenderer.invoke('storage', 'get', key),
    set: (key, value) => ipcRenderer.invoke('storage', 'set', key, value)
  },
  plugin: {
    request: (name, input) => ipcRenderer.invoke('plugin-request', name, input),
    on(name, listener) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(listener)
      return { dispose: () => listeners.get(name).delete(listener) }
    }
  },
  shell: { openExternal: (url) => ipcRenderer.invoke('open-external', url) },
  /** Only in the desktop app: the downloaded update ({ version, required } or null), and restarting into it. */
  desktopApp: {
    update: () => ipcRenderer.invoke('app-update', 'get'),
    restart: () => ipcRenderer.invoke('app-update', 'restart')
  }
})
