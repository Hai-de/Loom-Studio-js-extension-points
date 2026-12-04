/* global AbortController, crypto, structuredClone */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { activate } from '../server.js'

test('saves, authorizes, runs, and refreshes server scripts without auto-running new source', async () => {
  const harness = createHarness()
  await activate(harness.ctx)

  const saved = await harness.rpc('js-extension-points.saveScript', {
    name: 'Observer',
    runtime: 'server',
    source: `
      export async function activate(api) {
        await api.hooks.register({
          hookId: 'loom.extension.activated',
          version: 1,
          key: 'observer',
          handler: payload => { api.logger.info('observed', { event: 'test.observed' }) },
        })
        return { dispose() {} }
      }
    `,
  })
  assert.equal(saved.script.enabled, false)
  assert.equal(saved.script.recordVersion, 1)
  assert.equal(harness.hookRegistrations.length, 0)

  const enabled = await harness.rpc('js-extension-points.authorizeScript', {
    recordId: saved.script.recordId,
    expectedVersion: saved.script.recordVersion,
    enabled: true,
    capabilities: {
      hooks: {
        handle: ['loom.*'],
        define: ['js-extension-points.user.*'],
        invoke: ['js-extension-points.*'],
      },
      records: { read: false, write: false },
      configs: { read: false, write: false },
      state: { read: false, subscribe: false, write: false },
      history: { read: false },
    },
  })
  assert.equal(enabled.script.enabled, true)
  assert.equal(enabled.runtime.find(item => item.recordId === saved.script.recordId)?.state, 'running')
  assert.equal(harness.hookRegistrations.length, 1)
  assert.equal(harness.hookRegistrations[0].hookId, 'loom.extension.activated')
  assert.equal(typeof harness.hookRegistrations[0].handler, 'function')

  const updated = await harness.rpc('js-extension-points.saveScript', {
    recordId: saved.script.recordId,
    expectedVersion: enabled.script.recordVersion,
    name: 'Observer v2',
    runtime: 'server',
    source: 'export async function activate() { throw new Error("must not auto-run") }',
  })
  assert.equal(updated.script.enabled, true)
  assert.equal(updated.script.sourceSha256 === updated.script.activeSourceSha256, false)
  const latestRuntime = (await harness.rpc('js-extension-points.listRuntime', {})).scripts
  assert.equal(latestRuntime.find(item => item.recordId === saved.script.recordId)?.state, 'refresh_required')
  assert.equal(harness.hookRegistrations.length, 0)
  assert.deepEqual(harness.diagnostics, [])

  await harness.dispose()
})

test('runs a server script with dynamic Hook Contracts', async () => {
  const harness = createHarness()
  await activate(harness.ctx)
  const saved = await harness.rpc('js-extension-points.saveScript', {
    name: 'Contract Owner',
    runtime: 'server',
    source: `
      export async function activate(api) {
        const contract = await api.hooks.define({
          key: 'customHook',
          version: 1,
          mode: 'observe',
          title: 'Custom Hook',
          stability: 'experimental',
          visibility: 'public',
          invocableBy: 'public',
          inputSchema: { type: 'object' },
          observationMode: 'sequential',
        })
        api.logger.info(contract.contractId, { event: 'test.contract' })
      }
    `,
  })
  await harness.rpc('js-extension-points.authorizeScript', {
    recordId: saved.script.recordId,
    expectedVersion: saved.script.recordVersion,
    enabled: true,
    capabilities: {
      hooks: { handle: [], define: ['js-extension-points.user.*'], invoke: [] },
      records: { read: false, write: false },
      configs: { read: false, write: false },
      state: { read: false, subscribe: false, write: false },
      history: { read: false },
    },
  })
  assert.equal(harness.contracts.length, 1)
  assert.match(harness.contracts[0].id, /^js-extension-points\.user\.[A-Za-z0-9._-]+$/)
  assert.deepEqual(harness.contracts[0].options.runtimeSource.id, saved.script.recordId)

  const denied = await harness.rpc('js-extension-points.saveScript', {
    name: 'Denied',
    runtime: 'server',
    source: 'export async function activate() {}',
  })
  await harness.rpc('js-extension-points.authorizeScript', {
    recordId: denied.script.recordId,
    expectedVersion: denied.script.recordVersion,
    enabled: true,
    capabilities: {
      hooks: { handle: [], define: [], invoke: [] },
      records: { read: false, write: false },
      configs: { read: false, write: false },
      state: { read: false, subscribe: false, write: false },
      history: { read: false },
    },
  })
  const runtime = (await harness.rpc('js-extension-points.listRuntime', {})).scripts
  assert.equal(runtime.find(item => item.recordId === denied.script.recordId)?.state, 'running')
  await harness.dispose()
})

test('rejects script access when the per-script capability is not granted', async () => {
  const harness = createHarness()
  await activate(harness.ctx)
  const saved = await harness.rpc('js-extension-points.saveScript', {
    name: 'Denied History',
    runtime: 'server',
    source: `
      export async function activate(api) {
        await api.history.project({
          source: { kind: 'narrative', timelineId: 'timeline-1', branchId: 'branch-1' },
          phase: 'display',
        })
      }
    `,
  })
  await harness.rpc('js-extension-points.authorizeScript', {
    recordId: saved.script.recordId,
    expectedVersion: saved.script.recordVersion,
    enabled: true,
    capabilities: {
      hooks: { handle: [], define: [], invoke: [] },
      records: { read: false, write: false },
      configs: { read: false, write: false },
      state: { read: false, subscribe: false, write: false },
      history: { read: false },
    },
  })
  const runtime = (await harness.rpc('js-extension-points.listRuntime', {})).scripts
    .find(item => item.recordId === saved.script.recordId)
  assert.equal(runtime?.state, 'failed')
  assert.match(runtime?.error ?? '', /history\.read/)
  assert.equal(harness.diagnostics.length, 1)
  assert.equal(harness.diagnostics[0].code, 'js-extension-points.script.activation_failed')
  await harness.dispose()
})

test('exposes only enabled adopted client sources to the client runtime', async () => {
  const harness = createHarness()
  await activate(harness.ctx)
  const saved = await harness.rpc('js-extension-points.saveScript', {
    name: 'Client Script',
    runtime: 'client',
    source: 'export async function activate() {}',
  })
  let active = await harness.rpc('js-extension-points.listActiveScripts', {})
  assert.deepEqual(active.scripts, [])

  await harness.rpc('js-extension-points.authorizeScript', {
    recordId: saved.script.recordId,
    expectedVersion: saved.script.recordVersion,
    enabled: true,
    capabilities: {
      hooks: { handle: [], define: [], invoke: [] },
      records: { read: false, write: false },
      configs: { read: false, write: false },
      state: { read: false, subscribe: false, write: false },
      history: { read: false },
    },
  })
  active = await harness.rpc('js-extension-points.listActiveScripts', {})
  assert.equal(active.scripts.length, 1)
  assert.equal(active.scripts[0].runtime, 'client')
  assert.equal(active.scripts[0].source, 'export async function activate() {}')
  const runtime = (await harness.rpc('js-extension-points.listRuntime', {})).scripts
  assert.equal(runtime.find(item => item.recordId === saved.script.recordId)?.state, 'unsupported_runtime')
  await harness.dispose()
})

test('lists visible server Hook contracts with handler metadata', async () => {
  const harness = createHarness()
  await activate(harness.ctx)
  const result = await harness.rpc('js-extension-points.listHooks', { includeHandlers: true })
  assert.equal(result.hooks.length, 1)
  assert.equal(result.hooks[0].contract.id, 'loom.extension.activated')
  assert.deepEqual(harness.hookListQueries.at(-1), { includeHandlers: true })
  await harness.dispose()
})

test('lets server scripts define and handle transform, guard, and action Hooks', async () => {
  const harness = createHarness()
  await activate(harness.ctx)
  const saved = await harness.rpc('js-extension-points.saveScript', {
    name: 'Mode Script',
    runtime: 'server',
    source: `
      export async function activate(api) {
        const transform = await api.hooks.define({
          key: 'transformHook', version: 1, mode: 'transform', title: 'Transform',
          stability: 'experimental', visibility: 'public', invocableBy: 'public',
          inputSchema: { type: 'object' }, resultSchema: { type: 'object' }, errorPolicy: 'fail-closed',
        })
        await api.hooks.register({
          hookId: transform.contractId, version: 1, key: 'transform',
          handler: payload => ({ value: payload.value + 1 }),
        })

        const guard = await api.hooks.define({
          key: 'guardHook', version: 1, mode: 'guard', title: 'Guard',
          stability: 'experimental', visibility: 'public', invocableBy: 'public',
          inputSchema: { type: 'object' }, errorPolicy: 'fail-closed',
        })
        await api.hooks.register({
          hookId: guard.contractId, version: 1, key: 'guard',
          handler: () => ({ decision: 'deny', reason: 'script policy' }),
        })

        const action = await api.hooks.define({
          key: 'actionHook', version: 1, mode: 'action', title: 'Action',
          stability: 'experimental', visibility: 'public', invocableBy: 'public',
          inputSchema: { type: 'object' }, resultSchema: { type: 'object' },
          errorPolicy: 'fail-closed', maxHandlers: 1,
        })
        await api.hooks.register({
          hookId: action.contractId, version: 1, key: 'action',
          handler: () => ({ ok: true }),
        })
      }
    `,
  })
  await harness.rpc('js-extension-points.authorizeScript', {
    recordId: saved.script.recordId,
    expectedVersion: saved.script.recordVersion,
    enabled: true,
    capabilities: {
      hooks: {
        handle: ['js-extension-points.*'],
        define: ['js-extension-points.user.*'],
        invoke: [],
      },
      records: { read: false, write: false },
      configs: { read: false, write: false },
      state: { read: false, subscribe: false, write: false },
      history: { read: false },
    },
  })
  assert.deepEqual(harness.contracts.map(contract => contract.mode), ['transform', 'guard', 'action'])
  assert.equal(harness.hookRegistrations.length, 3)
  const transform = harness.hookRegistrations.find(registration => registration.key.endsWith('-transform'))
  const guard = harness.hookRegistrations.find(registration => registration.key.endsWith('-guard'))
  const action = harness.hookRegistrations.find(registration => registration.key.endsWith('-action'))
  assert.deepEqual(await transform.handler({ value: 1 }, {}), { value: 2 })
  assert.deepEqual(await guard.handler({}, {}), { decision: 'deny', reason: 'script policy' })
  assert.deepEqual(await action.handler({}, {}), { ok: true })
  await harness.dispose()
})

test('manages typed script settings and write-only secrets', async () => {
  const harness = createHarness()
  await activate(harness.ctx)
  const saved = await harness.rpc('js-extension-points.saveScript', {
    name: 'Settings Script',
    runtime: 'server',
    source: 'export async function activate() {}',
    settings: [
      { key: 'endpoint', type: 'text', label: 'Endpoint', default: 'https://example.test' },
      { key: 'auto', type: 'boolean', label: 'Auto', default: false },
      { key: 'timeout', type: 'number', label: 'Timeout', default: 1000, min: 100, max: 5000 },
      { key: 'apiKey', type: 'secret', label: 'API Key', required: true, placeholder: 'sk-...' },
    ],
  })
  let settings = await harness.rpc('js-extension-points.getScriptSettings', { recordId: saved.script.recordId })
  assert.deepEqual(settings.values, { endpoint: 'https://example.test', auto: false, timeout: 1000 })
  assert.deepEqual(settings.secrets.apiKey, { configured: false })

  settings = await harness.rpc('js-extension-points.saveScriptSettings', {
    recordId: saved.script.recordId,
    values: { endpoint: 'https://changed.test', auto: true, timeout: 2500 },
  })
  assert.deepEqual(settings.values, { endpoint: 'https://changed.test', auto: true, timeout: 2500 })

  const set = await harness.rpc('js-extension-points.setScriptSecret', {
    recordId: saved.script.recordId,
    key: 'apiKey',
    value: 'sk-test-secret',
  })
  assert.equal(set.status.configured, true)
  settings = await harness.rpc('js-extension-points.getScriptSettings', { recordId: saved.script.recordId })
  assert.equal(settings.secrets.apiKey.configured, true)

  await harness.rpc('js-extension-points.removeScriptSecret', { recordId: saved.script.recordId, key: 'apiKey' })
  settings = await harness.rpc('js-extension-points.getScriptSettings', { recordId: saved.script.recordId })
  assert.equal(settings.secrets.apiKey.configured, false)
  await harness.dispose()
})

test('imports a Revnovel script bundle as a disabled script', async () => {
  const harness = createHarness()
  await activate(harness.ctx)
  const bundle = await readRevnovelBundle()
  const installed = await harness.rpc('js-extension-points.importScript', { bundle })
  assert.equal(installed.script.enabled, false)
  assert.equal(installed.script.activeSourceSha256, '')
  assert.equal(installed.script.runtime, 'server')
  assert.equal(installed.script.settings.length, 6)
  assert.equal(installed.script.capabilities.narrative.postprocess, true)
  assert.deepEqual(installed.script.capabilities.credentials.use, ['apiKey'])
  assert.equal(installed.script.capabilities.settings.read, true)
  assert.match(installed.script.source, /api\.narrative\.registerPostprocessor/)
  assert.match(installed.script.source, /api\.credentials\.use\('apiKey'/)
  await harness.dispose()
})

test('rejects invalid script bundle files', async () => {
  const harness = createHarness()
  await activate(harness.ctx)
  await assert.rejects(
    () => harness.rpc('js-extension-points.importScript', { bundle: { format: 'unknown', formatVersion: 1, script: {} } }),
    /不支持的脚本文件格式/,
  )
  await assert.rejects(
    () => harness.rpc('js-extension-points.importScript', { bundle: { format: 'loom-js-extension-script', formatVersion: 99, script: {} } }),
    /不支持的脚本文件版本/,
  )
  await harness.dispose()
})

test('runs the migrated Revnovel example through script settings, credentials, and narrative processing', async () => {
  const harness = createHarness()
  await activate(harness.ctx)
  const bundle = await readRevnovelBundle()
  const installed = await harness.rpc('js-extension-points.importScript', { bundle })
  const recordId = installed.script.recordId
  await harness.rpc('js-extension-points.saveScriptSettings', {
    recordId,
    values: {
      baseUrl: 'https://revnovel.example/core/v1',
      model: '',
      autoApply: false,
      timeoutMs: 30000,
      maxChars: 30000,
    },
  })
  await harness.rpc('js-extension-points.setScriptSecret', { recordId, key: 'apiKey', value: 'sk-rw-test' })
  await harness.rpc('js-extension-points.authorizeScript', {
    recordId,
    expectedVersion: installed.script.recordVersion,
    enabled: true,
    capabilities: installed.script.capabilities,
  })
  assert.equal(harness.narrativeProcessors.length, 1)
  const processor = harness.narrativeProcessors[0]
  assert.equal(processor.label, '修改正文')
  const originalFetch = globalThis.fetch
  const requests = []
  globalThis.fetch = async (url, init) => {
    requests.push({ url, init })
    return sseResponse([
      'data: {"choices":[{"delta":{"content":"改写"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"正文"}}]}\n\n',
      'data: [DONE]\n\n',
    ])
  }
  try {
    const automaticSkipped = await processor.process({
      mode: 'automatic',
      text: '原稿',
      target: { scope: 'timeline', timelineId: 'timeline-1', branchId: 'branch-1' },
      signal: new AbortController().signal,
    })
    assert.equal(automaticSkipped, undefined)
    assert.equal(requests.length, 0)

    const manual = await processor.process({
      mode: 'manual',
      text: '原稿正文',
      target: { scope: 'timeline', timelineId: 'timeline-1', branchId: 'branch-1' },
      nodeId: 'node-1',
      signal: new AbortController().signal,
      reportProgress() {},
    })
    assert.deepEqual(manual, { text: '改写正文' })
    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, 'https://revnovel.example/core/v1/chat/completions')
    assert.equal(requests[0].init.headers.Authorization, 'Bearer sk-rw-test')

    await harness.rpc('js-extension-points.saveScriptSettings', {
      recordId,
      values: { autoApply: true },
    })
    const automatic = await processor.process({
      mode: 'automatic',
      text: '自动原稿',
      target: { scope: 'timeline', timelineId: 'timeline-1', branchId: 'branch-1' },
      signal: new AbortController().signal,
    })
    assert.equal(automatic.text, '改写正文')
    assert.equal(requests.length, 2)
  } finally {
    globalThis.fetch = originalFetch
    await harness.dispose()
  }
})

test('exposes settings, credentials, and narrative postprocessors to a server script', async () => {
  const harness = createHarness()
  await activate(harness.ctx)
  const saved = await harness.rpc('js-extension-points.saveScript', {
    name: 'Postprocessor Script',
    runtime: 'server',
    source: `
      export async function activate(api) {
        globalThis.__settingsProbe = await api.settings.get()
        globalThis.__credentialProbe = await api.credentials.use('apiKey', async value => value)
        await api.narrative.registerPostprocessor({
          id: 'rewrite',
          label: 'Rewrite',
          description: 'Rewrite narrative text',
          orderIndex: 50,
          async process(input) {
            return { text: input.text + '!', diagnostics: [{ message: input.mode }] }
          },
        })
      }
    `,
    settings: [
      { key: 'mode', type: 'text', label: 'Mode', default: 'manual' },
      { key: 'apiKey', type: 'secret', label: 'API Key', required: true },
    ],
  })
  await harness.rpc('js-extension-points.setScriptSecret', {
    recordId: saved.script.recordId,
    key: 'apiKey',
    value: 'secret-value',
  })
  await harness.rpc('js-extension-points.authorizeScript', {
    recordId: saved.script.recordId,
    expectedVersion: saved.script.recordVersion,
    enabled: true,
    capabilities: {
      hooks: { handle: [], define: [], invoke: [] },
      records: { read: false, write: false },
      configs: { read: false, write: false },
      state: { read: false, subscribe: false, write: false },
      history: { read: false },
      settings: { read: true },
      credentials: { use: ['apiKey'] },
      narrative: { postprocess: true },
    },
  })
  assert.deepEqual(globalThis.__settingsProbe, { mode: 'manual' })
  assert.equal(globalThis.__credentialProbe, 'secret-value')
  assert.equal(harness.narrativeProcessors.length, 1)
  assert.match(harness.narrativeProcessors[0].id, /^js-extension-points\/user-.*\/rewrite$/)
  const result = await harness.narrativeProcessors[0].process({
    mode: 'manual',
    text: 'hello',
    target: { scope: 'timeline', timelineId: 'timeline-1', branchId: 'branch-1' },
    signal: new AbortController().signal,
  })
  assert.deepEqual(result, { text: 'hello!', diagnostics: [{ message: 'manual' }] })
  await harness.dispose()
  assert.equal(harness.narrativeProcessors.length, 0)
  delete globalThis.__settingsProbe
  delete globalThis.__credentialProbe
})

test('registers Agent Tools and gates script save with user approval', async () => {
  const harness = createHarness()
  await activate(harness.ctx)
  assert.deepEqual(harness.agentTools.map(tool => tool.toolId).sort(), [
    'js-extension-points/authorize_script',
    'js-extension-points/list_scripts',
    'js-extension-points/save_script',
  ])
  const saveTool = harness.agentTools.find(tool => tool.toolId === 'js-extension-points/save_script')
  assert.ok(saveTool?.options?.approve)
  const approvals = []
  const argumentsValue = {
    name: 'Approved script',
    runtime: 'server',
    source: 'export async function activate() {}',
  }
  const decision = await saveTool.options.approve({
    toolId: 'js-extension-points/save_script',
    input: { arguments: argumentsValue },
    signal: new AbortController().signal,
    requestUserApproval: async request => {
      approvals.push(request)
      return { decision: 'allow' }
    },
  })
  assert.deepEqual(decision, { decision: 'allow' })
  assert.equal(approvals.length, 1)
  assert.match(approvals[0].message, /保存本身不会执行代码/)
  assert.equal(approvals[0].preview.kind, 'text')
  assert.equal(approvals[0].preview.content, argumentsValue.source)

  const saved = await saveTool.handler({ arguments: argumentsValue })
  assert.equal(saved.ok, true)
  assert.equal(saved.script.name, 'Approved script')
  assert.equal(saved.script.enabled, false)
  assert.equal('source' in saved.script, false)
  await harness.dispose()
})

async function readRevnovelBundle() {
  return JSON.parse(await readFile(new URL('../examples/revnovel-narrative-rewriter.loom-script.json', import.meta.url), 'utf8'))
}

function sseResponse(chunks) {
  const encoder = new TextEncoder()
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  }), { headers: { 'content-type': 'text/event-stream' } })
}

function createHarness() {
  const records = new Map()
  let nextRecord = 1
  const rpcHandlers = new Map()
  const hookRegistrations = []
  const contracts = []
  const diagnostics = []
  const agentTools = []
  const hookListQueries = []
  const configs = new Map()
  const credentials = new Map()
  const narrativeProcessors = []
  const disposers = []
  const lifecycle = new AbortController()
  const logger = {
    child: () => logger,
    log: () => {},
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  }
  const recordsApi = {
    async list(query = {}) {
      return [...records.values()].filter(record => (!query.recordType || record.recordType === query.recordType) && record.scope.kind === (query.scope?.kind ?? 'global'))
    },
    async get(recordId) { return records.get(recordId) ?? null },
    async create(input) {
      const id = `record-${nextRecord++}`
      const record = { id, version: 1, recordType: input.recordType, scope: input.scope, data: structuredClone(input.data), bindings: input.bindings ?? [], createdAt: now(), updatedAt: now() }
      records.set(id, record)
      return structuredClone(record)
    },
    async update(input) {
      const record = records.get(input.recordId)
      if (!record) throw new Error('record not found')
      if (record.version !== input.expectedVersion) throw new Error('version conflict')
      record.version += 1
      record.data = structuredClone(input.data)
      record.updatedAt = now()
      return structuredClone(record)
    },
    async delete(input) {
      const record = records.get(input.recordId)
      if (!record) throw new Error('record not found')
      if (record.version !== input.expectedVersion) throw new Error('version conflict')
      records.delete(input.recordId)
    },
  }
  const ctx = {
    logger,
    lifecycle: {
      signal: lifecycle.signal,
      onDispose: callback => { disposers.push(callback) },
    },
    diagnostics: { report: input => { diagnostics.push(input) } },
    rpc: { register: (name, handler) => { rpcHandlers.set(name, handler); return { dispose() {} } } },
    agentTools: {
      register(toolId, handler, options) {
        agentTools.push({ toolId, handler, options })
        return { dispose() {} }
      },
    },
    storage: {
      records: recordsApi,
      configs: {
        async list() { return [...configs.values()].map(entry => structuredClone(entry)) },
        async get(input) { return configs.get(input.key) ? structuredClone(configs.get(input.key)) : null },
        async upsert(input) {
          const existing = configs.get(input.key)
          if (existing && input.expectedVersion !== undefined && existing.version !== input.expectedVersion) throw new Error('version conflict')
          const entry = {
            id: `config-${input.key}`,
            packageId: 'js-extension-points',
            scope: input.scope,
            key: input.key,
            value: structuredClone(input.value),
            version: existing ? existing.version + 1 : 1,
            createdAt: existing?.createdAt ?? now(),
            updatedAt: now(),
          }
          configs.set(input.key, entry)
          return structuredClone(entry)
        },
        async delete(input) {
          const existing = configs.get(input.key)
          if (existing && input.expectedVersion !== undefined && existing.version !== input.expectedVersion) throw new Error('version conflict')
          configs.delete(input.key)
        },
      },
    },
    credentials: {
      async status(input) {
        const entry = credentials.get(input.key)
        return entry ? { configured: true, updatedAt: entry.updatedAt } : { configured: false }
      },
      async set(input, value) {
        credentials.set(input.key, { value, updatedAt: now() })
        return { configured: true, updatedAt: credentials.get(input.key).updatedAt }
      },
      async remove(input) {
        credentials.delete(input.key)
        return { configured: false }
      },
      async use(input, operation) {
        const entry = credentials.get(input.key)
        if (!entry) throw new Error('credential missing')
        return await operation(entry.value)
      },
    },
    narrative: {
      registerPostprocessor(processor) {
        narrativeProcessors.push(processor)
        return { dispose: async () => { const index = narrativeProcessors.indexOf(processor); if (index >= 0) narrativeProcessors.splice(index, 1) } }
      },
    },
    hooks: {
      register(input) { hookRegistrations.push(input); return { dispose: async () => { const index = hookRegistrations.indexOf(input); if (index >= 0) hookRegistrations.splice(index, 1) } } },
      define(input, options) { contracts.push({ ...input, options }); return { dispose: async () => { const index = contracts.findIndex(item => item.id === input.id); if (index >= 0) contracts.splice(index, 1) } } },
      async invoke(input) { return { status: 'no_handler', invocationId: 'test', runtime: 'server', hookId: input.hookId, hookVersion: input.version, durationMs: 0, handlers: [] } },
      async list(input) {
        hookListQueries.push(input)
        return [{
          contract: { id: 'loom.extension.activated', version: 1, runtime: 'server', source: { kind: 'host', id: 'kernel' } },
          handlers: [],
        }]
      },
    },
    state: {
      async read() { throw new Error('not used') },
      async write() { throw new Error('not used') },
      subscribe() { throw new Error('not used') },
    },
    history: {
      async project() { throw new Error('not used') },
      async extract() { throw new Error('not used') },
    },
  }
  return {
    ctx,
    hookRegistrations,
    contracts,
    diagnostics,
    agentTools,
    hookListQueries,
    configs,
    credentials,
    narrativeProcessors,
    rpc: (name, params) => {
      const handler = rpcHandlers.get(name)
      if (!handler) throw new Error(`RPC not registered: ${name}`)
      return handler(params)
    },
    async dispose() {
      lifecycle.abort()
      for (const dispose of disposers.reverse()) await dispose()
    },
  }
}

function now() {
  return new Date().toISOString()
}
