/* global AbortController, structuredClone */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Worker as NodeWorker } from 'node:worker_threads'
import { createClientScriptRuntime } from '../lib/client-script-runtime.js'

class NodeWorkerAdapter {
  constructor(url) {
    this.worker = new NodeWorker(url)
    this.onmessage = undefined
    this.onerror = undefined
    this.worker.on('message', data => this.onmessage?.({ data }))
    this.worker.on('error', error => this.onerror?.({ error, message: error.message }))
  }
  postMessage(message) { this.worker.postMessage(message) }
  async terminate() { await this.worker.terminate() }
}

test('runs a client-worker script through the Web Worker message bridge', async () => {
  const harness = createHarness(clientWorkerScript(`
    export async function activate(api) {
      await api.hooks.define({
        key: 'workerContract',
        version: 1,
        mode: 'observe',
        title: 'Worker Contract',
        stability: 'experimental',
        visibility: 'public',
        invocableBy: 'public',
        inputSchema: { type: 'object' },
        observationMode: 'sequential',
      })
      await api.hooks.register({
        hookId: 'loom.client.command.invoked',
        version: 1,
        key: 'workerObserver',
        async handler(payload) {
          api.logger.info('worker handler ran', { event: 'test.worker_handler', data: payload })
          await api.configs.list({ scope: { kind: 'global' } })
        },
      })
      await api.hooks.register({
        hookId: 'example.worker.transform',
        version: 1,
        key: 'workerTransform',
        handler(payload, context) {
          if (context.mode !== 'transform') throw new Error('worker did not receive transform mode')
          return { value: payload.value + 1 }
        },
      })
    }
  `, { handle: ['loom.*', 'example.worker.*'], define: ['js-extension-points.user.*'] }))
  const runtime = createClientScriptRuntime(harness.ctx, {
    createWorker: () => new NodeWorkerAdapter(new URL('../lib/client-worker-entry.js', import.meta.url)),
  })
  try {
    const statuses = await runtime.reconcile()
    assert.equal(statuses.find(item => item.recordId === 'script-worker')?.state, 'running')
    assert.equal(harness.contracts.length, 1)
    assert.match(harness.contracts[0].id, /^js-extension-points\.user\.[A-Za-z0-9._-]+$/)
    assert.equal(harness.hookRegistrations.length, 2)
    const observer = harness.hookRegistrations.find(registration => registration.hookId === 'loom.client.command.invoked')
    const transform = harness.hookRegistrations.find(registration => registration.hookId === 'example.worker.transform')
    assert.ok(observer)
    assert.ok(transform)
    const result = await observer.handler({ value: 4 }, {})
    assert.equal(result, undefined)
    assert.deepEqual(await transform.handler({ value: 4 }, {
      mode: 'transform',
      invocationId: 'worker-invocation',
      caller: { kind: 'host', runtime: 'client', source: 'test' },
      handler: { packageId: 'example', moduleId: 'worker', instanceId: 'instance', runtime: 'client-worker', key: 'workerTransform' },
    }), { value: 5 })
    assert.deepEqual(harness.configListCalls, [{ scope: { kind: 'global' } }])
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(harness.logs.some(entry => entry.event === 'test.worker_handler'), true)
  } finally {
    await runtime.stopAll()
  }
})

test('reports a client-worker activation failure without leaving a running instance', async () => {
  const harness = createHarness(clientWorkerScript(`
    export async function activate() { throw new Error('worker activation exploded') }
  `, {}))
  const runtime = createClientScriptRuntime(harness.ctx, {
    createWorker: () => new NodeWorkerAdapter(new URL('../lib/client-worker-entry.js', import.meta.url)),
  })
  try {
    const statuses = await runtime.reconcile()
    const status = statuses.find(item => item.recordId === 'script-worker')
    assert.equal(status?.state, 'failed')
    assert.match(status?.error ?? '', /worker activation exploded/)
  } finally {
    await runtime.stopAll()
  }
})

function clientWorkerScript(source, hooks = {}) {
  return {
    recordId: 'script-worker',
    recordVersion: 5,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    name: 'Worker Script',
    runtime: 'client-worker',
    source,
    sourceSha256: 'b'.repeat(64),
    activeSourceSha256: 'b'.repeat(64),
    enabled: true,
    capabilities: {
      hooks: {
        handle: hooks.handle ?? [],
        define: hooks.define ?? [],
        invoke: hooks.invoke ?? [],
      },
      records: { read: false, write: false },
      configs: { read: true, write: false },
      state: { read: false, subscribe: false, write: false },
      history: { read: false },
    },
  }
}

function createHarness(script) {
  const hookRegistrations = []
  const contracts = []
  const logs = []
  const configListCalls = []
  const logger = {
    child: () => logger,
    log: () => {},
    debug: (_message, fields) => { if (fields?.event) logs.push(fields) },
    info: (_message, fields) => { if (fields?.event) logs.push(fields) },
    warn: (_message, fields) => { if (fields?.event) logs.push(fields) },
    error: (_message, fields) => { if (fields?.event) logs.push(fields) },
  }
  const ctx = {
    signal: new AbortController().signal,
    logger,
    rpc: { call: async method => method === 'js-extension-points.listActiveScripts' ? { scripts: [structuredClone(script)] } : { scripts: [] } },
    hooks: {
      register(input) { hookRegistrations.push(input); return { dispose: async () => {} } },
      define(input, options) { contracts.push({ ...input, options }); return { dispose: async () => {} } },
      async invoke(input) { return { status: 'no_handler', invocationId: 'test', runtime: 'client', hookId: input.hookId, hookVersion: input.version, durationMs: 0, handlers: [] } },
      async list() { return [] },
    },
    records: { async list() { return [] }, async get() { return null } },
    configs: {
      async list(input) { configListCalls.push(structuredClone(input)); return [] },
      async get() { return null },
      async upsert() { throw new Error('not used') },
    },
    state: { async get() { throw new Error('not used') } },
    history: { async project() { throw new Error('not used') }, async extract() { throw new Error('not used') } },
  }
  return { ctx, hookRegistrations, contracts, logs, configListCalls }
}
