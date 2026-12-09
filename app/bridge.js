// The `orca` object the panel was written against (it began as an Orca plugin), backed by the app's Rust side.
const { invoke } = window.__TAURI__.core
const { listen } = window.__TAURI__.event

const listeners = new Map()
void listen('plugin-event', ({ payload }) => {
  for (const listener of listeners.get(payload.name) ?? []) listener(payload.payload)
})

/** The Rust side answers a failure with its message; the panel reads failure.message. */
const call = (command, args) =>
  invoke(command, args).catch((failure) => {
    throw new Error(String(failure))
  })

window.orca = {
  locale: navigator.language,
  storage: {
    get: (key) => call('storage_get', { key }),
    set: (key, value) => call('storage_set', { key, value })
  },
  plugin: {
    request: (name, input) => call('plugin_request', { name, input: input ?? null }),
    on(name, listener) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(listener)
      return { dispose: () => listeners.get(name).delete(listener) }
    }
  },
  shell: { openExternal: (url) => call('open_external', { url }) },
  /** Only in the desktop app: the downloaded update ({ version, required } or null), restarting into it, and the settings window. */
  desktopApp: {
    update: () => call('app_update'),
    restart: () => call('app_restart'),
    openSettings: () => call('open_settings')
  }
}
