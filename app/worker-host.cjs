// Runs the Orca plugin's worker (build/worker.cjs) in its own process, as Orca does, so reading large
// logs never blocks the window. It gives the worker the parts of Orca's worker API it uses: storage,
// secrets and host calls go to the main process; panel requests come from it.
const { join } = require('node:path')

const port = process.parentPort
const handlers = new Map()
const waiting = new Map()
let nextId = 0

/** Asks the main process to do something only it can (storage, secrets, tray, notifications). */
function ask(method, ...args) {
  const id = ++nextId
  port.postMessage({ type: 'ask', id, method, args })
  return new Promise((resolve, reject) => waiting.set(id, { resolve, reject }))
}

port.on('message', async ({ data }) => {
  if (data.type === 'answer') {
    const call = waiting.get(data.id)
    waiting.delete(data.id)
    if (data.error) call.reject(new Error(data.error))
    else call.resolve(data.value)
    return
  }
  if (data.type === 'request') {
    const handler = handlers.get(data.name)
    try {
      if (!handler) throw new Error('No such request: ' + data.name)
      const value = await handler(data.input, { panel: { id: 'popup', surface: 'panel', contributionId: 'ai-token-ranking' }, signal: new AbortController().signal })
      port.postMessage({ type: 'reply', id: data.id, value })
    } catch (failure) {
      port.postMessage({ type: 'reply', id: data.id, error: failure instanceof Error ? failure.message : String(failure) })
    }
  }
})

const store = (kind) => ({
  get: (key) => ask(kind + '.get', key),
  set: (key, value) => ask(kind + '.set', key, value),
  delete: (key) => ask(kind + '.delete', key)
})

require(join(__dirname, '..', 'build', 'worker.cjs')).default({
  storage: store('storage'),
  secrets: store('secrets'),
  log: (line) => console.log('[worker] ' + line),
  commands: { register: () => ({ dispose() {} }) },
  panels: {
    handle(name, handler) {
      handlers.set(name, handler)
      return { dispose: () => handlers.delete(name) }
    },
    post(event, payload) {
      port.postMessage({ type: 'event', event, payload })
    }
  },
  host: { call: (method, params) => ask('host.' + method, params) }
})
