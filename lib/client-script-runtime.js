/* global AbortController, AbortSignal, Blob, Element, URL, document, structuredClone */
import {
  HOOK_ID_PATTERN,
  SCRIPT_HOOK_KEY_PATTERN,
  hasHookSelector,
  matchesHookSelector,
  normalizeScriptCapabilities,
  randomSafeId,
  scriptCapability,
} from './capabilities.js'

const sourcePreviewLimit = 160

export function createClientScriptRuntime(ctx, options = {}) {
  const importScript = options.importSource ?? importSource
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
        if (script.runtime === 'client' && script.source.trim()) {
          desired.set(script.recordId, script)
        } else if (script.runtime === 'client-worker') {
          statuses.set(script.recordId, {
            recordId: script.recordId,
            state: 'unsupported_runtime',
            recordVersion: script.recordVersion,
            sourceSha256: script.sourceSha256,
            runtime: script.runtime,
          })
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
        await startRun(script)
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
    const logger = ctx.logger.child(`script.${randomSafeId(script.recordId)}`)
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

  async function stopRun(run) {
    run.abortController.abort()
    running.delete(run.script.recordId)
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
