/* global AbortController, AbortSignal, Buffer, DOMException, structuredClone */
import {
  HOOK_ID_PATTERN,
  SCRIPT_HOOK_KEY_PATTERN,
  SCRIPT_RECORD_TYPE,
  SCRIPT_SCOPE,
  hasHookSelector,
  matchesHookSelector,
  normalizeScriptCapabilities,
  randomSafeId,
  scriptCapability,
  scriptLogNamespace,
} from './capabilities.js'
import {
  normalizeScriptSettings,
  readScriptSettingValues,
  scriptSettingCredentialKey,
} from './script-settings.js'

const SCRIPT_SOURCE_PREVIEW_LIMIT = 160
const RUNTIMES = new Set(['server', 'client', 'client-worker'])

export function createScriptRuntime(ctx, options = {}) {
  const logger = options.logger ?? ctx.logger
  const running = new Map()
  const statuses = new Map()
  let queue = Promise.resolve()

  function serialize(work) {
    const next = queue.then(work)
    queue = next.then(() => undefined, () => undefined)
    return next
  }

  async function reconcile() {
    return await serialize(async () => {
      const records = await ctx.storage.records.list({ scope: SCRIPT_SCOPE, recordType: SCRIPT_RECORD_TYPE })
      const entries = records.map(toScriptEntry)
      const desired = new Map()
      for (const entry of entries) {
        statuses.set(entry.recordId, statusFor(entry))
        if (entry.data.runtime === 'server'
          && entry.data.enabled
          && entry.data.activeSourceSha256 === entry.data.sourceSha256
          && entry.data.source.trim()) {
          desired.set(entry.recordId, entry)
        }
      }

      for (const [recordId, run] of [...running.entries()]) {
        const next = desired.get(recordId)
        if (!next || next.data.sourceSha256 !== run.sourceSha256) {
          await stopRun(run)
          statuses.set(recordId, statusFor(entries.find(item => item.recordId === recordId) ?? next ?? run.entry))
        }
      }

      for (const entry of desired.values()) {
        const signature = runSignature(entry)
        const existing = running.get(entry.recordId)
        if (existing?.signature === signature) {
          statuses.set(entry.recordId, runningStatus(existing, entry))
          continue
        }
        if (existing) await stopRun(existing)
        await startRun(entry)
      }

      for (const entry of entries) {
        if (!running.has(entry.recordId) && !statuses.has(entry.recordId)) statuses.set(entry.recordId, statusFor(entry))
      }
      return listRuntime()
    })
  }

  async function startRun(entry) {
    const abortController = new AbortController()
    const run = {
      entry,
      sourceSha256: entry.data.sourceSha256,
      signature: runSignature(entry),
      abortController,
      handles: [],
      adoptedAt: new Date().toISOString(),
    }
    running.set(entry.recordId, run)
    const signal = AbortSignal.any([ctx.lifecycle.signal, abortController.signal])
    const scriptLogger = logger.child(scriptLogNamespace(entry.recordId))
    try {
      if (signal.aborted) throw new DOMException('Script runtime disposed', 'AbortError')
      const api = createScriptApi(ctx, entry, run, scriptLogger, signal)
      const module = await import(`data:text/javascript;base64,${Buffer.from(entry.data.source, 'utf8').toString('base64')}#record=${encodeURIComponent(entry.recordId)}&version=${entry.version}`)
      if (typeof module.activate !== 'function') throw new Error('Script must export activate(api)')
      const returnedHandle = await module.activate(api)
      if (returnedHandle) trackRunHandle(run, returnedHandle)
      signal.throwIfAborted()
      statuses.set(entry.recordId, runningStatus(run, entry))
      scriptLogger.info('Server script activated', {
        event: 'script.activated',
        data: { recordId: entry.recordId, recordVersion: entry.version, sourceSha256: entry.data.sourceSha256.slice(0, 12) },
      })
    } catch (error) {
      await stopRun(run)
      const message = error instanceof Error ? error.message : String(error)
      statuses.set(entry.recordId, {
        recordId: entry.recordId,
        state: 'failed',
        recordVersion: entry.version,
        adoptedSourceSha256: entry.data.sourceSha256,
        error: message,
      })
      ctx.diagnostics.report({
        severity: 'error',
        code: 'js-extension-points.script.activation_failed',
        message: `Server script failed to activate: ${message}`,
        source: 'js-extension-points',
        details: {
          recordId: entry.recordId,
          recordVersion: entry.version,
          sourcePreview: entry.data.source.slice(0, SCRIPT_SOURCE_PREVIEW_LIMIT),
        },
      })
      scriptLogger.error('Server script activation failed', {
        event: 'script.activation_failed',
        data: { recordId: entry.recordId, message },
      })
    }
  }

  async function stopRun(run) {
    run.abortController.abort()
    running.delete(run.entry.recordId)
    const errors = []
    for (const handle of run.handles.splice(0).reverse()) {
      try { await handle.dispose() } catch (error) { errors.push(error) }
    }
    if (errors.length) {
      ctx.diagnostics.report({
        severity: 'warning',
        code: 'js-extension-points.script.dispose_failed',
        message: `Server script cleanup failed: ${errors.map(error => error instanceof Error ? error.message : String(error)).join('; ')}`,
        source: 'js-extension-points',
        details: { recordId: run.entry.recordId },
      })
    }
  }

  async function stopAll() {
    await serialize(async () => {
      for (const run of [...running.values()].reverse()) await stopRun(run)
      statuses.clear()
    })
  }

  function listRuntime() {
    return [...statuses.values()].sort((left, right) => left.recordId.localeCompare(right.recordId)).map(status => structuredClone(status))
  }

  function statusFor(entry) {
    if (entry.data.runtime !== 'server') {
      return {
        recordId: entry.recordId,
        state: 'unsupported_runtime',
        recordVersion: entry.version,
        sourceSha256: entry.data.sourceSha256,
        runtime: entry.data.runtime,
      }
    }
    if (!entry.data.enabled) return {
      recordId: entry.recordId,
      state: 'stopped',
      recordVersion: entry.version,
      sourceSha256: entry.data.sourceSha256,
    }
    if (entry.data.activeSourceSha256 !== entry.data.sourceSha256) return {
      recordId: entry.recordId,
      state: 'refresh_required',
      recordVersion: entry.version,
      sourceSha256: entry.data.sourceSha256,
      adoptedSourceSha256: entry.data.activeSourceSha256,
    }
    return {
      recordId: entry.recordId,
      state: 'ready',
      recordVersion: entry.version,
      sourceSha256: entry.data.sourceSha256,
    }
  }

  function runningStatus(run, entry) {
    return {
      recordId: entry.recordId,
      state: 'running',
      recordVersion: run.entry.version,
      sourceSha256: run.entry.data.sourceSha256,
      startedAt: run.adoptedAt,
    }
  }

  return { reconcile, stopAll, listRuntime }
}

export function toScriptEntry(record) {
  return {
    recordId: record.id,
    version: record.version,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    data: normalizeScriptData(record.data),
  }
}

export function normalizeScriptData(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Script Record data')
  const data = value
  if (data.schemaVersion !== 1) throw new Error('Unsupported Script Record schema')
  for (const key of ['name', 'runtime', 'source', 'sourceSha256', 'activeSourceSha256']) {
    if (typeof data[key] !== 'string') throw new Error(`Script Record ${key} must be a string`)
  }
  if (!RUNTIMES.has(data.runtime)) throw new Error(`Script Record runtime is invalid: ${data.runtime}`)
  if (typeof data.enabled !== 'boolean') throw new Error('Script Record enabled must be a boolean')
  return {
    schemaVersion: 1,
    name: data.name,
    ...(typeof data.description === 'string' ? { description: data.description } : {}),
    runtime: data.runtime,
    source: data.source,
    sourceSha256: data.sourceSha256,
    activeSourceSha256: data.activeSourceSha256,
    enabled: data.enabled,
    capabilities: normalizeScriptCapabilities(data.capabilities),
    settings: normalizeScriptSettings(data.settings),
    ...(Number.isInteger(data.suggestedOrder) ? { suggestedOrder: data.suggestedOrder } : {}),
  }
}

function createScriptApi(ctx, entry, run, scriptLogger, signal) {
  const capabilities = normalizeScriptCapabilities(entry.data.capabilities)
  const hashPrefix = entry.data.sourceSha256.slice(0, 8)
  const slug = randomSafeId(entry.recordId)
  const scriptController = run.abortController
  function trackHandle(handle) {
    trackRunHandle(run, handle)
    return handle
  }
  function assertCapability(group, action) {
    scriptCapability(capabilities, group, action)
  }
  return {
    script: {
      recordId: entry.recordId,
      recordVersion: entry.version,
      sourceSha256: entry.data.sourceSha256,
      name: entry.data.name,
      runtime: 'server',
    },
    capabilities: structuredClone(capabilities),
    signal,
    logger: scriptLogger,
    hooks: {
      register: async input => {
        if (!input || typeof input !== 'object') throw new Error('Hook registration must be an object')
        if (typeof input.hookId !== 'string' || !HOOK_ID_PATTERN.test(input.hookId)) throw new Error(`Hook id is invalid: ${String(input.hookId)}`)
        if (!Number.isInteger(input.version) || input.version < 1) throw new Error('Hook version must be a positive integer')
        if (typeof input.key !== 'string' || !SCRIPT_HOOK_KEY_PATTERN.test(input.key)) throw new Error(`Hook handler key is invalid: ${String(input.key)}`)
        if (typeof input.handler !== 'function') throw new Error('Hook handler must be a function')
        if (!hasHookSelector(capabilities.hooks.handle, input.hookId)) throw Object.assign(new Error(`Script capability is not granted: hooks.handle ${input.hookId}`), { code: 'script.capability_denied' })
        const handle = ctx.hooks.register({
          hookId: input.hookId,
          version: input.version,
          key: `script-${slug}-${hashPrefix}-${input.key}`,
          handler: input.handler,
          ...(input.suggestedOrder === undefined ? {} : { suggestedOrder: input.suggestedOrder }),
          metadata: { scriptRecordId: entry.recordId, recordVersion: entry.version, sourceSha256: entry.data.sourceSha256 },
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
        const handle = ctx.hooks.define({ ...definitionInput, id: contractId }, {
          runtimeSource: { id: entry.recordId, version: String(entry.version), label: entry.data.name },
        })
        trackHandle(handle)
        return {
          contractId,
          dispose: () => handle.dispose(),
        }
      },
      invoke: async input => {
        if (!input || typeof input !== 'object' || typeof input.hookId !== 'string') throw new Error('Hook invocation must include hookId')
        if (!hasHookSelector(capabilities.hooks.invoke, input.hookId)) throw Object.assign(new Error(`Script capability is not granted: hooks.invoke ${input.hookId}`), { code: 'script.capability_denied' })
        return await ctx.hooks.invoke(input)
      },
      list: async input => await ctx.hooks.list(input),
    },
    records: {
      list: async input => { assertCapability('records', 'read'); return await ctx.storage.records.list({ ...(input ?? {}), scope: input?.scope ?? SCRIPT_SCOPE }) },
      get: async recordId => { assertCapability('records', 'read'); return await ctx.storage.records.get(recordId) },
      create: async input => { assertCapability('records', 'write'); return await ctx.storage.records.create(input) },
      update: async input => { assertCapability('records', 'write'); return await ctx.storage.records.update(input) },
      delete: async input => { assertCapability('records', 'write'); return await ctx.storage.records.delete(input) },
    },
    configs: {
      list: async input => { assertCapability('configs', 'read'); return await ctx.storage.configs.list(input) },
      get: async input => { assertCapability('configs', 'read'); return await ctx.storage.configs.get(input) },
      upsert: async input => { assertCapability('configs', 'write'); return await ctx.storage.configs.upsert(input) },
      delete: async input => { assertCapability('configs', 'write'); return await ctx.storage.configs.delete(input) },
    },
    state: {
      get: async target => { assertCapability('state', 'read'); return await ctx.state.read(target) },
      write: async input => { assertCapability('state', 'write'); return await ctx.state.write(input) },
      subscribe: (input, handler) => {
        assertCapability('state', 'subscribe')
        const handle = ctx.state.subscribe(input, handler)
        trackHandle(handle)
        return handle
      },
    },
    history: {
      project: async input => { assertCapability('history', 'read'); return await ctx.history.project(input) },
      extract: async input => { assertCapability('history', 'read'); return await ctx.history.extract(input) },
    },
    settings: {
      get: async key => {
        if (capabilities.settings.read !== true) {
          throw Object.assign(new Error('Script capability is not granted: settings.read'), { code: 'script.capability_denied' })
        }
        const values = await readScriptSettingValues(ctx, entry.recordId, entry.data.settings)
        if (key === undefined) return values
        if (typeof key !== 'string') throw new Error('Settings key must be a string')
        return values[key]
      },
    },
    credentials: {
      use: async (key, operation) => {
        if (typeof key !== 'string' || !key) throw new Error('Credential key is required')
        if (typeof operation !== 'function') throw new Error('Credential operation must be a function')
        if (!entry.data.settings.some(setting => setting.key === key && setting.type === 'secret')) {
          throw Object.assign(new Error(`Secret setting is not declared: ${key}`), { code: 'script.capability_denied' })
        }
        if (!capabilities.credentials.use.some(selector => selector === '*' || selector === key)) {
          throw Object.assign(new Error(`Script capability is not granted: credentials.use ${key}`), { code: 'script.capability_denied' })
        }
        return await ctx.credentials.use({
          key: scriptSettingCredentialKey(entry.recordId, key),
          scope: { kind: 'global' },
        }, operation)
      },
    },
    narrative: {
      registerPostprocessor: async processor => {
        if (capabilities.narrative.postprocess !== true) {
          throw Object.assign(new Error('Script capability is not granted: narrative.postprocess'), { code: 'script.capability_denied' })
        }
        if (!processor || typeof processor !== 'object') throw new Error('Narrative postprocessor must be an object')
        if (typeof processor.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(processor.id)) throw new Error('Narrative postprocessor id is invalid')
        if (typeof processor.label !== 'string' || !processor.label.trim() || processor.label.length > 255) throw new Error('Narrative postprocessor label is required')
        if (processor.description !== undefined && (typeof processor.description !== 'string' || processor.description.length > 2048)) throw new Error('Narrative postprocessor description is invalid')
        if (processor.orderIndex !== undefined && !Number.isSafeInteger(processor.orderIndex)) throw new Error('Narrative postprocessor orderIndex is invalid')
        if (typeof processor.process !== 'function') throw new Error('Narrative postprocessor process handler is required')
        const handle = ctx.narrative.registerPostprocessor({
          id: `js-extension-points/user-${slug}-${hashPrefix}/${processor.id}`,
          label: processor.label,
          ...(processor.description === undefined ? {} : { description: processor.description }),
          ...(processor.orderIndex === undefined ? {} : { orderIndex: processor.orderIndex }),
          process: input => processor.process(input),
        })
        trackHandle(handle)
        return handle
      },
    },
    // Keep the lifecycle signal available to callbacks that need their own cleanup.
    get __scriptController() { return scriptController },
  }
}

function runSignature(entry) {
  return JSON.stringify([entry.recordId, entry.version, entry.data.sourceSha256, entry.data.capabilities, entry.data.settings])
}

function trackRunHandle(run, handle) {
  if (handle && typeof handle.dispose === 'function') run.handles.push(handle)
}
