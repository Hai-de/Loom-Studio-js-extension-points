/* global AbortController, Buffer, structuredClone */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createClientScriptRuntime } from '../lib/client-script-runtime.js'

test('loads enabled client scripts, registers hooks, and disposes them', async () => {
  const harness = createHarness([clientScript(`
    export async function activate(api) {
      const handle = await api.hooks.register({
        hookId: 'loom.client.extensionActivated',
        version: 1,
        key: 'client-observer',
        handler: () => {},
      })
      return { dispose: async () => { await handle.dispose(); globalThis.__clientScriptDisposed = true } }
    }
  `, { handle: ['loom.*'] })])
  const runtime = createClientScriptRuntime(harness.ctx, { importSource: harness.importSource })
  const statuses = await runtime.reconcile()
  assert.equal(statuses.find(item => item.recordId === 'script-client')?.state, 'running')
  assert.equal(harness.hookRegistrations.length, 1)
  assert.equal(harness.hookRegistrations[0].hookId, 'loom.client.extensionActivated')
  await runtime.stopAll()
  assert.equal(globalThis.__clientScriptDisposed, true)
  delete globalThis.__clientScriptDisposed
  assert.deepEqual(runtime.listRuntime(), [])
})

test('lets a client script create and clean up a DOM container', async () => {
  const created = []
  class FakeElement {
    constructor(tagName) {
      this.tagName = tagName
      this.dataset = {}
      this.style = {}
      this.children = []
      this.removed = false
    }
    append(child) { this.children.push(child) }
    remove() { this.removed = true }
  }
  const previousDocument = globalThis.document
  const previousElement = globalThis.Element
  const body = new FakeElement('body')
  globalThis.Element = FakeElement
  globalThis.document = {
    body,
    getElementById: () => null,
    createElement: tagName => {
      const element = new FakeElement(tagName)
      created.push(element)
      return element
    },
  }
  try {
    const harness = createHarness([clientScript(`
      export async function activate(api) {
        const container = api.ui.createContainer({ id: 'script-ui-root', className: 'custom' })
        container.dataset.mounted = 'yes'
      }
    `)])
    const runtime = createClientScriptRuntime(harness.ctx, { importSource: harness.importSource })
    await runtime.reconcile()
    const container = created.find(element => element.id === 'script-ui-root')
    assert.equal(container?.dataset.mounted, 'yes')
    assert.equal(container?.className, 'custom')
    assert.equal(container?.removed, false)
    await runtime.stopAll()
    assert.equal(container?.removed, true)
    assert.equal(created.some(element => element.id === 'js-extension-points-ui-layer'), true)
    assert.equal(body.children.length, 1)
  } finally {
    globalThis.document = previousDocument
    globalThis.Element = previousElement
  }
})

test('runs client dynamic Hook Contracts with the generated user namespace', async () => {
  const harness = createHarness([clientScript(`
    export async function activate(api) {
      const contract = await api.hooks.define({
        key: 'clientContract',
        version: 1,
        mode: 'transform',
        title: 'Client Contract',
        stability: 'experimental',
        visibility: 'public',
        invocableBy: 'public',
        inputSchema: { type: 'object' },
        resultSchema: { type: 'object' },
        errorPolicy: 'fail-closed',
      })
      await api.hooks.register({
        hookId: contract.contractId,
        version: 1,
        key: 'clientTransform',
        handler: payload => ({ value: payload.value + 1 }),
      })
    }
  `, { handle: ['js-extension-points.*'], define: ['js-extension-points.user.*'] })])
  const runtime = createClientScriptRuntime(harness.ctx, { importSource: harness.importSource })
  await runtime.reconcile()
  assert.equal(harness.contracts.length, 1)
  assert.match(harness.contracts[0].id, /^js-extension-points\.user\.[A-Za-z0-9._-]+$/)
  assert.equal(harness.contracts[0].mode, 'transform')
  assert.equal(harness.contracts[0].options.runtimeSource.id, 'script-client')
  assert.equal(harness.hookRegistrations.length, 1)
  assert.deepEqual(await harness.hookRegistrations[0].handler({ value: 2 }, {}), { value: 3 })
  await runtime.stopAll()
})

test('fails a client script when its per-script capability is not granted', async () => {
  const harness = createHarness([clientScript(`
    export async function activate(api) {
      await api.configs.upsert({ scope: { kind: 'global' }, key: 'value', value: 1 })
    }
  `, {})])
  const runtime = createClientScriptRuntime(harness.ctx, { importSource: harness.importSource })
  const statuses = await runtime.reconcile()
  const status = statuses.find(item => item.recordId === 'script-client')
  assert.equal(status?.state, 'failed')
  assert.match(status?.error ?? '', /configs\.write/)
  await runtime.stopAll()
})

function clientScript(source, hooks = {}) {
  return {
    recordId: 'script-client',
    recordVersion: 3,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    name: 'Client Script',
    runtime: 'client',
    source,
    sourceSha256: 'a'.repeat(64),
    activeSourceSha256: 'a'.repeat(64),
    enabled: true,
    capabilities: {
      hooks: {
        handle: hooks.handle ?? [],
        define: hooks.define ?? [],
        invoke: hooks.invoke ?? [],
      },
      records: { read: false, write: false },
      configs: { read: false, write: false },
      state: { read: false, subscribe: false, write: false },
      history: { read: false },
    },
  }
}

function createHarness(scripts) {
  const hookRegistrations = []
  const contracts = []
  const logger = {
    child: () => logger,
    log: () => {},
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  }
  let importCounter = 0
  const ctx = {
    signal: new AbortController().signal,
    logger,
    rpc: { call: async method => method === 'js-extension-points.listActiveScripts' ? { scripts: structuredClone(scripts) } : { scripts: [] } },
    hooks: {
      register(input) { hookRegistrations.push(input); return { dispose: async () => {} } },
      define(input, options) { contracts.push({ ...input, options }); return { dispose: async () => {} } },
      async invoke(input) { return { status: 'no_handler', invocationId: 'test', runtime: 'client', hookId: input.hookId, hookVersion: input.version, durationMs: 0, handlers: [] } },
      async list() { return [] },
    },
    records: { async list() { return [] }, async get() { return null } },
    configs: { async list() { return [] }, async get() { return null }, async upsert() { throw new Error('not used') }, subscribe() { throw new Error('not used') } },
    state: { async get() { throw new Error('not used') }, subscribe() { throw new Error('not used') } },
    history: { async project() { throw new Error('not used') }, async extract() { throw new Error('not used') } },
  }
  return {
    ctx,
    hookRegistrations,
    contracts,
    async importSource(source) {
      importCounter += 1
      const module = await import(`data:text/javascript;base64,${Buffer.from(source, 'utf8').toString('base64')}#test=${importCounter}`)
      return module
    },
  }
}

