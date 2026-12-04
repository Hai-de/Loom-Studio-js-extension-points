/* global AbortController, AbortSignal, Blob, Element, URL, Worker, document, structuredClone */
import {
  HOOK_ID_PATTERN,
  SCRIPT_HOOK_KEY_PATTERN,
  hasHookSelector,
  matchesHookSelector,
  normalizeScriptCapabilities,
  randomSafeId,
  scriptCapability,
  scriptLogNamespace,
} from './capabilities.js'

const sourcePreviewLimit = 160

export function createClientScriptRuntime(ctx, options = {}) {
  const importScript = options.importSource ?? importSource
  const createWorker = options.createWorker ?? (() => new Worker(new URL('./client-worker-entry.js', import.meta.url), { type: 'module' }))
  const running = new Map()
  const statuses = new Map()
  const containers = new Set()
  let queue = Promise.resolve()

  function serialize(work) {
    const next = queue.then(work)
    queue = next.then(() => undefined, () => undefined)
    return next
  }

  async function reconcile() {
    return await serialize(async () => {
      const response = await ctx.rpc.call('js-extension-points.listActiveScripts')
      const scripts = Array.isArray(response?.scripts) ? response.scripts : []
      const desired = new Map()
      for (const script of scripts) {
        if ((script.runtime === 'client' || script.runtime === 'client-worker') && script.source.trim()) {
          desired.set(script.recordId, script)
        }
      }

      for (const [recordId, run] of [...running.entries()]) {
        const next = desired.get(recordId)
        if (!next || runSignature(next) !== run.signature) {
          await stopRun(run)
          statuses.delete(recordId)
        }
      }
      for (const [recordId] of [...statuses.entries()]) {
        if (!desired.has(recordId) && !scripts.some(script => script.recordId === recordId)) statuses.delete(recordId)
      }

      for (const script of desired.values()) {
        const existing = running.get(script.recordId)
        if (existing?.signature === runSignature(script)) {
          statuses.set(script.recordId, runningStatus(existing))
          continue
        }
        if (existing) await stopRun(existing)
        if (script.runtime === 'client-worker') await startWorkerRun(script)
        else await startRun(script)
      }
      return listRuntime()
    })
  }

  async function startRun(script) {
    const abortController = new AbortController()
    const run = {
      script,
      signature: runSignature(script),
      abortController,
      handles: [],
      containers: [],
      startedAt: new Date().toISOString(),
    }
    running.set(script.recordId, run)
    const signal = AbortSignal.any([ctx.signal, abortController.signal])
    const logger = ctx.logger.child(scriptLogNamespace(script.recordId))
    try {
      signal.throwIfAborted()
      const api = createScriptApi(script, run, logger, signal)
      const module = await importScript(script.source)
      if (typeof module.activate !== 'function') throw new Error('Script must export activate(api)')
      const handle = await module.activate(api)
      if (handle) trackRunHandle(run, handle)
      signal.throwIfAborted()
      statuses.set(script.recordId, runningStatus(run))
      logger.info('Client script activated', {
        event: 'script.activated',
        data: { recordId: script.recordId, recordVersion: script.recordVersion, sourceSha256: script.sourceSha256.slice(0, 12) },
      })
    } catch (error) {
      await stopRun(run)
      const message = error instanceof Error ? error.message : String(error)
      statuses.set(script.recordId, {
        recordId: script.recordId,
        state: 'failed',
        recordVersion: script.recordVersion,
        sourceSha256: script.sourceSha256,
        error: message,
      })
      logger.error('Client script activation failed', {
        event: 'script.activation_failed',
        data: { recordId: script.recordId, message, sourcePreview: script.source.slice(0, sourcePreviewLimit) },
      })
    }
  }

  async function startWorkerRun(script) {
    const abortController = new AbortController()
    let resolveReady
    let rejectReady
    const ready = new Promise((resolve, reject) => {
      resolveReady = resolve
      rejectReady = reject
    })
    const run = {
      script,
      signature: runSignature(script),
      abortController,
      handles: [],
      containers: [],
      startedAt: new Date().toISOString(),
      worker: undefined,
      workerReady: { promise: ready, resolve: resolveReady, reject: rejectReady },
      workerRequests: new Map(),
      nextWorkerRequestId: 1,
      workerRegistrations: new Map(),
      nextWorkerRegistrationId: 1,
    }
    running.set(script.recordId, run)
    const logger = ctx.logger.child(scriptLogNamespace(script.recordId))
    try {
      const worker = createWorker()
      run.worker = worker
      worker.onmessage = event => { void handleWorkerMessage(run, event.data, logger) }
      worker.onerror = event => {
        const error = event?.error instanceof Error ? event.error : new Error(event?.message ?? 'Client worker failed')
        run.workerReady.reject(error)
        void failWorkerRun(run, error, logger)
      }
      worker.postMessage({
        kind: 'init',
        source: script.source,
        script: {
          recordId: script.recordId,
          recordVersion: script.recordVersion,
          sourceSha256: script.sourceSha256,
          name: script.name,
          runtime: 'client-worker',
        },
        capabilities: normalizeScriptCapabilities(script.capabilities),
      })
      let timer
      try {
        await Promise.race([
          ready,
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Client worker script activation timed out')), 10_000) }),
        ])
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
      if (running.get(script.recordId) !== run) return
      statuses.set(script.recordId, runningStatus(run))
      logger.info('Client worker script activated', {
        event: 'script.activated',
        data: { recordId: script.recordId, recordVersion: script.recordVersion, sourceSha256: script.sourceSha256.slice(0, 12) },
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (running.get(script.recordId) === run) await stopRun(run)
      statuses.set(script.recordId, {
        recordId: script.recordId,
        state: 'failed',
        recordVersion: script.recordVersion,
        sourceSha256: script.sourceSha256,
        error: message,
      })
      logger.error('Client worker script activation failed', {
        event: 'script.activation_failed',
        data: { recordId: script.recordId, message, sourcePreview: script.source.slice(0, sourcePreviewLimit) },
      })
    }
  }

  async function failWorkerRun(run, error, logger) {
    if (running.get(run.script.recordId) !== run) return
    const message = error instanceof Error ? error.message : String(error)
    statuses.set(run.script.recordId, {
      recordId: run.script.recordId,
      state: 'failed',
      recordVersion: run.script.recordVersion,
      sourceSha256: run.script.sourceSha256,
      error: message,
    })
    await stopRun(run)
    logger.error('Client worker script failed', {
      event: 'script.worker_failed',
      data: { recordId: run.script.recordId, message },
    })
  }

  async function handleWorkerMessage(run, message, logger) {
    if (running.get(run.script.recordId) !== run || !message || typeof message !== 'object') return
    if (message.kind === 'ready') {
      run.workerReady.resolve()
      return
    }
    if (message.kind === 'failed') {
      const error = workerError(message.error)
      run.workerReady.reject(error)
      await failWorkerRun(run, error, logger)
      return
    }
    if (message.kind === 'log') {
      const level = ['debug', 'info', 'warn', 'error'].includes(message.level) ? message.level : 'info'
      logger[level](typeof message.message === 'string' ? message.message : 'Client worker log', message.fields && typeof message.fields === 'object' ? message.fields : undefined)
      return
    }
    if (message.kind === 'diagnostic') {
      logger.warn('Client worker script diagnostic', { event: 'script.worker_diagnostic', data: message.diagnostic })
      return
    }
    if (message.kind === 'request') {
      try {
        const value = await executeWorkerRequest(run, message.method, message.args, logger)
        run.worker?.postMessage({ kind: 'response', requestId: message.requestId, ok: true, value })
      } catch (error) {
        run.worker?.postMessage({ kind: 'response', requestId: message.requestId, ok: false, error: workerError(error) })
      }
      return
    }
    if (message.kind === 'hook-result') {
      const pending = run.workerRequests.get(message.requestId)
      if (!pending) return
      run.workerRequests.delete(message.requestId)
      if (message.ok) pending.resolve(message.value)
      else pending.reject(workerError(message.error))
    }
  }

  async function executeWorkerRequest(run, method, args, logger) {
    const capabilities = normalizeScriptCapabilities(run.script.capabilities)
    const hashPrefix = run.script.sourceSha256.slice(0, 8)
    const slug = randomSafeId(run.script.recordId)
    const assertCapability = (group, action) => scriptCapability(capabilities, group, action)
    const unavailable = capability => {
      throw Object.assign(new Error(`Script capability is unavailable in client-worker runtime: ${capability}`), { code: 'script.capability_unavailable' })
    }
    if (method === 'hooks.register') {
      const input = readWorkerObject(args, 'hooks.register')
      if (typeof input.hookId !== 'string' || !HOOK_ID_PATTERN.test(input.hookId)) throw new Error('Hook id is invalid')
      if (!Number.isInteger(input.version) || input.version < 1) throw new Error('Hook version must be a positive integer')
      if (typeof input.key !== 'string' || !SCRIPT_HOOK_KEY_PATTERN.test(input.key)) throw new Error('Hook handler key is invalid')
      if (!hasHookSelector(capabilities.hooks.handle, input.hookId)) throw Object.assign(new Error(`Script capability is not granted: hooks.handle ${input.hookId}`), { code: 'script.capability_denied' })
      const handle = await ctx.hooks.register({
        hookId: input.hookId,
        version: input.version,
        key: `script-${slug}-${hashPrefix}-${input.key}`,
        handler: async (payload, context) => await requestWorkerHook(run, {
          hookId: input.hookId,
          version: input.version,
          key: input.key,
          payload,
          context: serializeHookContext(context),
        }),
        ...(input.suggestedOrder === undefined ? {} : { suggestedOrder: input.suggestedOrder }),
        metadata: { scriptRecordId: run.script.recordId, recordVersion: run.script.recordVersion, sourceSha256: run.script.sourceSha256, ...(input.metadata ?? {}) },
      })
      return registerWorkerHandle(run, handle)
    }
    if (method === 'hooks.define') {
      const input = readWorkerObject(args, 'hooks.define')
      if (typeof input.key !== 'string' || !SCRIPT_HOOK_KEY_PATTERN.test(input.key)) throw new Error('Hook contract key is invalid')
      const contractId = `js-extension-points.user.${slug}.${hashPrefix}.${input.key}`
      if (!capabilities.hooks.define.some(selector => matchesHookSelector(selector, contractId))) {
        throw Object.assign(new Error(`Script capability is not granted: hooks.define ${contractId}`), { code: 'script.capability_denied' })
      }
      const definition = readWorkerObject(input.definition, 'hooks.define.definition')
      const handle = await ctx.hooks.define({ ...definition, id: contractId }, {
        runtimeSource: { id: run.script.recordId, version: String(run.script.recordVersion), label: run.script.name },
      })
      return { ...registerWorkerHandle(run, handle), contractId }
    }
    if (method === 'hooks.unregister') {
      const input = readWorkerObject(args, 'hooks.unregister')
      const registrationId = input.registrationId
      const handle = run.workerRegistrations.get(registrationId)
      if (!handle) return
      run.workerRegistrations.delete(registrationId)
      removeRunHandle(run, handle)
      await handle.dispose()
      return
    }
    if (method === 'hooks.invoke') {
      const input = readWorkerObject(args, 'hooks.invoke')
      if (typeof input.hookId !== 'string') throw new Error('Hook invocation must include hookId')
      if (!hasHookSelector(capabilities.hooks.invoke, input.hookId)) throw Object.assign(new Error(`Script capability is not granted: hooks.invoke ${input.hookId}`), { code: 'script.capability_denied' })
      return await ctx.hooks.invoke(input)
    }
    if (method === 'hooks.list') return await ctx.hooks.list(args)
    if (method === 'records.list') { assertCapability('records', 'read'); return await ctx.records.list(args) }
    if (method === 'records.get') { assertCapability('records', 'read'); return await ctx.records.get(args) }
    if (method === 'records.create' || method === 'records.update' || method === 'records.delete') {
      assertCapability('records', 'write'); unavailable(method)
    }
    if (method === 'configs.list') { assertCapability('configs', 'read'); return await ctx.configs.list(args) }
    if (method === 'configs.get') { assertCapability('configs', 'read'); return await ctx.configs.get(args) }
    if (method === 'configs.upsert') { assertCapability('configs', 'write'); return await ctx.configs.upsert(args) }
    if (method === 'configs.delete') { assertCapability('configs', 'write'); unavailable(method) }
    if (method === 'state.get') { assertCapability('state', 'read'); return await ctx.state.get(args) }
    if (method === 'state.write') { assertCapability('state', 'write'); unavailable(method) }
    if (method === 'history.project') { assertCapability('history', 'read'); return await ctx.history.project(args) }
    if (method === 'history.extract') { assertCapability('history', 'read'); return await ctx.history.extract(args) }
    logger.warn('Client worker requested an unsupported host method', { event: 'script.worker_unsupported_method', data: { method } })
    throw Object.assign(new Error(`Unsupported client-worker host method: ${method}`), { code: 'script.capability_unavailable' })
  }

  async function requestWorkerHook(run, input) {
    const requestId = run.nextWorkerRequestId++
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        run.workerRequests.delete(requestId)
        reject(new Error('Client worker Hook handler timed out'))
      }, 10_000)
      run.workerRequests.set(requestId, {
        resolve: value => { clearTimeout(timer); resolve(value) },
        reject: error => { clearTimeout(timer); reject(error) },
      })
      run.worker?.postMessage({ kind: 'hook-invoke', requestId, ...input })
    })
  }

  function registerWorkerHandle(run, handle) {
    const registrationId = run.nextWorkerRegistrationId++
    run.workerRegistrations.set(registrationId, handle)
    trackRunHandle(run, handle)
    return { registrationId }
  }

  async function stopRun(run) {
    if (run.stopping) return
    run.stopping = true
    run.abortController.abort()
    running.delete(run.script.recordId)
    if (run.worker) {
      try { run.worker.postMessage({ kind: 'dispose' }) } catch { /* worker already stopped */ }
      for (const pending of run.workerRequests?.values() ?? []) pending.reject(new Error('Client worker script stopped'))
      run.workerRequests?.clear()
      try { await run.worker.terminate() } catch { /* worker already stopped */ }
    }
    for (const container of run.containers.splice(0).reverse()) {
      try { container.remove() } catch { /* detached document */ }
    }
    for (const handle of run.handles.splice(0).reverse()) {
      try { await handle.dispose() } catch (error) {
        ctx.logger.warn('Client script cleanup failed', {
          event: 'script.dispose_failed',
          data: { recordId: run.script.recordId, message: error instanceof Error ? error.message : String(error) },
        })
      }
    }
  }

  async function stopAll() {
    await serialize(async () => {
      for (const run of [...running.values()].reverse()) await stopRun(run)
      for (const container of [...containers].reverse()) {
        try { container.remove() } catch { /* detached document */ }
      }
      containers.clear()
      statuses.clear()
    })
  }

  function listRuntime() {
    return [...statuses.values()]
      .sort((left, right) => left.recordId.localeCompare(right.recordId))
      .map(status => structuredClone(status))
  }

  function runningStatus(run) {
    return {
      recordId: run.script.recordId,
      state: 'running',
      recordVersion: run.script.recordVersion,
      sourceSha256: run.script.sourceSha256,
      runtime: run.script.runtime,
      startedAt: run.startedAt,
    }
  }

  function createScriptApi(script, run, logger, signal) {
    const capabilities = normalizeScriptCapabilities(script.capabilities)
    const hashPrefix = script.sourceSha256.slice(0, 8)
    const slug = randomSafeId(script.recordId)
    function trackHandle(handle) {
      trackRunHandle(run, handle)
      return handle
    }
    function assertCapability(group, action) {
      scriptCapability(capabilities, group, action)
    }
    function unavailable(capability) {
      throw Object.assign(new Error(`Script capability is unavailable in client runtime: ${capability}`), { code: 'script.capability_unavailable' })
    }
    return {
      script: {
        recordId: script.recordId,
        recordVersion: script.recordVersion,
        sourceSha256: script.sourceSha256,
        name: script.name,
        runtime: 'client',
      },
      capabilities: structuredClone(capabilities),
      signal,
      logger,
      ui: {
        createContainer(options = {}) {
          if (options.parent !== undefined && !(options.parent instanceof Element)) throw new Error('ui.createContainer parent must be an Element')
          const container = document.createElement('div')
          container.dataset.jsExtensionScript = script.recordId
          if (typeof options.id === 'string' && options.id) container.id = options.id
          if (typeof options.className === 'string' && options.className) container.className = options.className
          container.style.pointerEvents = 'auto'
          const parent = options.parent ?? ensureUiLayer()
          parent.append(container)
          run.containers.push(container)
          containers.add(container)
          return container
        },
        removeContainer(container) {
          if (!(container instanceof Element)) return
          container.remove()
          const index = run.containers.indexOf(container)
          if (index >= 0) run.containers.splice(index, 1)
          containers.delete(container)
        },
      },
      hooks: {
        register: async input => {
          if (!input || typeof input !== 'object') throw new Error('Hook registration must be an object')
          if (typeof input.hookId !== 'string' || !HOOK_ID_PATTERN.test(input.hookId)) throw new Error(`Hook id is invalid: ${String(input.hookId)}`)
          if (!Number.isInteger(input.version) || input.version < 1) throw new Error('Hook version must be a positive integer')
          if (typeof input.key !== 'string' || !SCRIPT_HOOK_KEY_PATTERN.test(input.key)) throw new Error(`Hook handler key is invalid: ${String(input.key)}`)
          if (typeof input.handler !== 'function') throw new Error('Hook handler must be a function')
          if (!hasHookSelector(capabilities.hooks.handle, input.hookId)) throw Object.assign(new Error(`Script capability is not granted: hooks.handle ${input.hookId}`), { code: 'script.capability_denied' })
          const handle = await ctx.hooks.register({
            hookId: input.hookId,
            version: input.version,
            key: `script-${slug}-${hashPrefix}-${input.key}`,
            handler: input.handler,
            ...(input.suggestedOrder === undefined ? {} : { suggestedOrder: input.suggestedOrder }),
            metadata: { scriptRecordId: script.recordId, recordVersion: script.recordVersion, sourceSha256: script.sourceSha256 },
          })
          return trackHandle(handle)
        },
        define: async input => {
          if (!input || typeof input !== 'object') throw new Error('Hook contract definition must be an object')
          if (typeof input.key !== 'string' || !SCRIPT_HOOK_KEY_PATTERN.test(input.key)) throw new Error(`Hook contract key is invalid: ${String(input.key)}`)
          const contractId = `js-extension-points.user.${slug}.${hashPrefix}.${input.key}`
          if (!capabilities.hooks.define.some(selector => matchesHookSelector(selector, contractId))) {
            throw Object.assign(new Error(`Script capability is not granted: hooks.define ${contractId}`), { code: 'script.capability_denied' })
          }
          const { key: _key, ...definitionInput } = input
          const handle = await ctx.hooks.define({ ...definitionInput, id: contractId }, {
            runtimeSource: { id: script.recordId, version: String(script.recordVersion), label: script.name },
          })
          trackHandle(handle)
          return { contractId, dispose: () => handle.dispose() }
        },
        invoke: async input => {
          if (!input || typeof input !== 'object' || typeof input.hookId !== 'string') throw new Error('Hook invocation must include hookId')
          if (!hasHookSelector(capabilities.hooks.invoke, input.hookId)) throw Object.assign(new Error(`Script capability is not granted: hooks.invoke ${input.hookId}`), { code: 'script.capability_denied' })
          return await ctx.hooks.invoke(input)
        },
        list: async input => await ctx.hooks.list(input),
      },
      records: {
        list: async input => { assertCapability('records', 'read'); return await ctx.records.list(input) },
        get: async recordId => { assertCapability('records', 'read'); return await ctx.records.get(recordId) },
        create: async () => { assertCapability('records', 'write'); unavailable('records.create') },
        update: async () => { assertCapability('records', 'write'); unavailable('records.update') },
        delete: async () => { assertCapability('records', 'write'); unavailable('records.delete') },
      },
      configs: {
        list: async input => { assertCapability('configs', 'read'); return await ctx.configs.list(input) },
        get: async input => { assertCapability('configs', 'read'); return await ctx.configs.get(input) },
        upsert: async input => { assertCapability('configs', 'write'); return await ctx.configs.upsert(input) },
        delete: async () => { assertCapability('configs', 'write'); unavailable('configs.delete') },
        subscribe: (input, handler) => {
          assertCapability('configs', 'read')
          return trackHandle(ctx.configs.subscribe(input, handler))
        },
      },
      state: {
        get: async target => { assertCapability('state', 'read'); return await ctx.state.get(target) },
        write: async () => { assertCapability('state', 'write'); unavailable('state.write') },
        subscribe: (target, handler, onError) => {
          assertCapability('state', 'subscribe')
          return trackHandle(ctx.state.subscribe(target, handler, onError))
        },
      },
      history: {
        project: async input => { assertCapability('history', 'read'); return await ctx.history.project(input) },
        extract: async input => { assertCapability('history', 'read'); return await ctx.history.extract(input) },
      },
    }
  }

  return { reconcile, stopAll, listRuntime, createScriptApi }
}

async function importSource(source) {
  const blob = new Blob([source], { type: 'text/javascript' })
  const url = URL.createObjectURL(blob)
  try {
    return await import(/* @vite-ignore */ url)
  } finally {
    URL.revokeObjectURL(url)
  }
}

function serializeHookContext(context) {
  return {
    ...(context?.mode === undefined ? {} : { mode: context.mode }),
    ...(context?.invocationId === undefined ? {} : { invocationId: context.invocationId }),
    ...(context?.caller === undefined ? {} : { caller: structuredClone(context.caller) }),
    ...(context?.handler === undefined ? {} : { handler: structuredClone(context.handler) }),
    ...(context?.metadata === undefined ? {} : { metadata: structuredClone(context.metadata) }),
  }
}

function removeRunHandle(run, handle) {
  const index = run.handles.indexOf(handle)
  if (index >= 0) run.handles.splice(index, 1)
}

function readWorkerObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`)
  return value
}

function workerError(value) {
  const error = new Error(typeof value?.message === 'string' ? value.message : 'Client worker request failed')
  if (typeof value?.name === 'string') error.name = value.name
  if (typeof value?.code === 'string') error.code = value.code
  return error
}

function ensureUiLayer() {
  let layer = document.getElementById('js-extension-points-ui-layer')
  if (!layer) {
    layer = document.createElement('div')
    layer.id = 'js-extension-points-ui-layer'
    layer.dataset.jsExtensionPoints = 'ui-layer'
    layer.style.position = 'fixed'
    layer.style.inset = '0'
    layer.style.pointerEvents = 'none'
    layer.style.zIndex = '2147483000'
    document.body.append(layer)
  }
  return layer
}

function runSignature(script) {
  return JSON.stringify([script.recordId, script.recordVersion, script.sourceSha256, script.capabilities])
}

function trackRunHandle(run, handle) {
  if (handle && typeof handle.dispose === 'function') run.handles.push(handle)
}
