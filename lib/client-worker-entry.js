/* global AbortController, Blob, Buffer, URL, process, self, structuredClone */
import {
  HOOK_ID_PATTERN,
  SCRIPT_HOOK_KEY_PATTERN,
  hasHookSelector,
  matchesHookSelector,
  normalizeScriptCapabilities,
  randomSafeId,
  scriptCapability,
} from './capabilities.js'

const isNodeWorker = typeof self === 'undefined'
const nodePort = isNodeWorker ? (await import('node:worker_threads')).parentPort : undefined
const handlers = new Map()
const pending = new Map()
const abortController = new AbortController()
let nextRequestId = 1
let returnedHandle
let capabilities = normalizeScriptCapabilities(undefined)
let script

function send(message) {
  if (nodePort) nodePort.postMessage(message)
  else self.postMessage(message)
}

function listen(handler) {
  if (nodePort) nodePort.on('message', value => void handler(value))
  else self.onmessage = event => void handler(event.data)
}

function request(method, args) {
  const requestId = nextRequestId++
  return new Promise((resolve, reject) => {
    pending.set(requestId, { resolve, reject })
    send({ kind: 'request', requestId, method, args })
  })
}

function errorPayload(error) {
  return {
    name: error instanceof Error ? error.name : 'Error',
    message: error instanceof Error ? error.message : String(error),
    ...(error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? { code: error.code } : {}),
  }
}

function makeLogger() {
  const logger = {
    debug: (message, fields) => send({ kind: 'log', level: 'debug', message, fields }),
    info: (message, fields) => send({ kind: 'log', level: 'info', message, fields }),
    warn: (message, fields) => send({ kind: 'log', level: 'warn', message, fields }),
    error: (message, fields) => send({ kind: 'log', level: 'error', message, fields }),
    child: () => logger,
  }
  return logger
}

function createApi() {
  const logger = makeLogger()
  const hashPrefix = script.sourceSha256.slice(0, 8)
  const slug = randomSafeId(script.recordId)
  function assertCapability(group, action) {
    scriptCapability(capabilities, group, action)
  }
  function unavailable(capability) {
    throw Object.assign(new Error(`Script capability is unavailable in client-worker runtime: ${capability}`), { code: 'script.capability_unavailable' })
  }
  return {
    script,
    capabilities: structuredClone(capabilities),
    signal: abortController.signal,
    logger,
    ui: {
      createContainer() { unavailable('ui.createContainer') },
      removeContainer() { unavailable('ui.removeContainer') },
    },
    hooks: {
      async register(input) {
        if (!input || typeof input !== 'object') throw new Error('Hook registration must be an object')
        if (typeof input.hookId !== 'string' || !HOOK_ID_PATTERN.test(input.hookId)) throw new Error(`Hook id is invalid: ${String(input.hookId)}`)
        if (!Number.isInteger(input.version) || input.version < 1) throw new Error('Hook version must be a positive integer')
        if (typeof input.key !== 'string' || !SCRIPT_HOOK_KEY_PATTERN.test(input.key)) throw new Error(`Hook handler key is invalid: ${String(input.key)}`)
        if (typeof input.handler !== 'function') throw new Error('Hook handler must be a function')
        if (!hasHookSelector(capabilities.hooks.handle, input.hookId)) throw Object.assign(new Error(`Script capability is not granted: hooks.handle ${input.hookId}`), { code: 'script.capability_denied' })
        const handlerId = localHandlerId(input.hookId, input.version, input.key)
        handlers.set(handlerId, input.handler)
        try {
          const result = await request('hooks.register', {
            hookId: input.hookId,
            version: input.version,
            key: input.key,
            ...(input.suggestedOrder === undefined ? {} : { suggestedOrder: input.suggestedOrder }),
            ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
          })
          return {
            async dispose() {
              handlers.delete(handlerId)
              await request('hooks.unregister', { registrationId: result.registrationId })
            },
          }
        } catch (error) {
          handlers.delete(handlerId)
          throw error
        }
      },
      async define(input) {
        if (!input || typeof input !== 'object') throw new Error('Hook contract definition must be an object')
        if (typeof input.key !== 'string' || !SCRIPT_HOOK_KEY_PATTERN.test(input.key)) throw new Error(`Hook contract key is invalid: ${String(input.key)}`)
        const contractId = `js-extension-points.user.${slug}.${hashPrefix}.${input.key}`
        if (!capabilities.hooks.define.some(selector => matchesHookSelector(selector, contractId))) {
          throw Object.assign(new Error(`Script capability is not granted: hooks.define ${contractId}`), { code: 'script.capability_denied' })
        }
        const { key: _key, ...definition } = input
        const result = await request('hooks.define', { key: input.key, definition })
        return {
          contractId: result.contractId,
          async dispose() {
            await request('hooks.unregister', { registrationId: result.registrationId })
          },
        }
      },
      async invoke(input) {
        if (!input || typeof input !== 'object' || typeof input.hookId !== 'string') throw new Error('Hook invocation must include hookId')
        if (!hasHookSelector(capabilities.hooks.invoke, input.hookId)) throw Object.assign(new Error(`Script capability is not granted: hooks.invoke ${input.hookId}`), { code: 'script.capability_denied' })
        return await request('hooks.invoke', input)
      },
      async list(input) {
        return await request('hooks.list', input)
      },
    },
    records: {
      list: async input => { assertCapability('records', 'read'); return await request('records.list', input) },
      get: async recordId => { assertCapability('records', 'read'); return await request('records.get', recordId) },
      create: async input => { assertCapability('records', 'write'); return await request('records.create', input) },
      update: async input => { assertCapability('records', 'write'); return await request('records.update', input) },
      delete: async input => { assertCapability('records', 'write'); return await request('records.delete', input) },
    },
    configs: {
      list: async input => { assertCapability('configs', 'read'); return await request('configs.list', input) },
      get: async input => { assertCapability('configs', 'read'); return await request('configs.get', input) },
      upsert: async input => { assertCapability('configs', 'write'); return await request('configs.upsert', input) },
      delete: async input => { assertCapability('configs', 'write'); return await request('configs.delete', input) },
      subscribe: () => { assertCapability('configs', 'read'); unavailable('configs.subscribe') },
    },
    state: {
      get: async target => { assertCapability('state', 'read'); return await request('state.get', target) },
      write: async input => { assertCapability('state', 'write'); return await request('state.write', input) },
      subscribe: () => { assertCapability('state', 'subscribe'); unavailable('state.subscribe') },
    },
    history: {
      project: async input => { assertCapability('history', 'read'); return await request('history.project', input) },
      extract: async input => { assertCapability('history', 'read'); return await request('history.extract', input) },
    },
  }
}

async function importUserSource(source) {
  if (isNodeWorker) {
    return await import(`data:text/javascript;base64,${Buffer.from(source, 'utf8').toString('base64')}#worker=${Date.now()}`)
  }
  const blob = new Blob([source], { type: 'text/javascript' })
  const url = URL.createObjectURL(blob)
  try {
    return await import(/* @vite-ignore */ url)
  } finally {
    URL.revokeObjectURL(url)
  }
}

async function initialize(message) {
  script = message.script
  capabilities = normalizeScriptCapabilities(message.capabilities ?? message.script.capabilities)
  const api = createApi()
  const module = await importUserSource(message.source)
  if (typeof module.activate !== 'function') throw new Error('Script must export activate(api)')
  returnedHandle = await module.activate(api)
  send({ kind: 'ready' })
}

async function invokeRegisteredHook(message) {
  const handler = handlers.get(localHandlerId(message.hookId, message.version, message.key))
  if (!handler) throw Object.assign(new Error(`Worker Hook handler not found: ${message.hookId}/${message.key}`), { code: 'hook.handler_missing' })
  const invocation = new AbortController()
  const context = {
    hookId: message.hookId,
    hookVersion: message.version,
    hookRuntime: 'client',
    mode: message.context?.mode ?? 'observe',
    invocationId: message.context?.invocationId,
    caller: message.context?.caller,
    handler: message.context?.handler,
    ...(message.context?.metadata === undefined ? {} : { metadata: message.context.metadata }),
    signal: invocation.signal,
    logger: makeLogger(),
    diagnostics: { report: diagnostic => send({ kind: 'diagnostic', diagnostic }) },
  }
  return await handler(message.payload, context)
}

listen(async message => {
  try {
    if (message.kind === 'init') {
      await initialize(message)
      return
    }
    if (message.kind === 'response') {
      const pendingRequest = pending.get(message.requestId)
      if (!pendingRequest) return
      pending.delete(message.requestId)
      if (message.ok) pendingRequest.resolve(message.value)
      else pendingRequest.reject(Object.assign(new Error(message.error?.message ?? 'Worker host request failed'), { name: message.error?.name, code: message.error?.code }))
      return
    }
    if (message.kind === 'hook-invoke') {
      try {
        const value = await invokeRegisteredHook(message)
        send({ kind: 'hook-result', requestId: message.requestId, ok: true, value })
      } catch (error) {
        send({ kind: 'hook-result', requestId: message.requestId, ok: false, error: errorPayload(error) })
      }
      return
    }
    if (message.kind === 'dispose') {
      abortController.abort()
      if (returnedHandle?.dispose) await returnedHandle.dispose()
      handlers.clear()
      send({ kind: 'disposed' })
      return
    }
  } catch (error) {
    send({ kind: 'failed', error: errorPayload(error) })
  }
})

function localHandlerId(hookId, version, key) {
  return `${hookId}@${version}:${key}`
}
