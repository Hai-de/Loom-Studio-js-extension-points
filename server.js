/* global structuredClone */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import {
  SCRIPT_RECORD_TYPE,
  SCRIPT_SCOPE,
  SCRIPT_SOURCE_MAX_BYTES,
  defaultScriptCapabilities,
  normalizeScriptCapabilities,
} from './lib/capabilities.js'
import { createScriptRuntime, normalizeScriptData, toScriptEntry } from './lib/script-runtime.js'
import {
  findSecretSetting,
  normalizeScriptSettings,
  readScriptSecretStatuses,
  readScriptSettingValues,
  saveScriptSettingValues,
  scriptSettingCredentialKey,
} from './lib/script-settings.js'

const SCRIPT_RUNTIMES = new Set(['server', 'client', 'client-worker'])
const MAX_NAME_LENGTH = 255
const MAX_DESCRIPTION_LENGTH = 4096
const EXAMPLE_SCRIPTS = {
  'revnovel-narrative-rewriter': {
    name: 'Revnovel 正文润色',
    description: '通过 Revnovel 原文改写服务处理叙事正文；支持长正文分段、自动改写和消息底部手动操作。',
    sourceUrl: new URL('./examples/revnovel-narrative-rewriter.js', import.meta.url),
    settings: [
      { key: 'apiKey', type: 'secret', label: 'Revnovel API Key', description: '保存在宿主 SecretStore 中，仅由脚本在调用 Revnovel 时借用。', required: true, placeholder: 'sk-rw-...' },
      { key: 'baseUrl', type: 'text', label: '原文改写 Base URL', description: '默认使用 https://revnovel.org/core/v1；脚本会请求该地址下的 /chat/completions。', default: 'https://revnovel.org/core/v1' },
      { key: 'model', type: 'text', label: '模型（可选）', description: '留空时不发送 model 字段。', default: '' },
      { key: 'autoApply', type: 'boolean', label: '自动改写', description: '开启后最终叙事正文会自动经过 Revnovel 改写。', default: false },
      { key: 'timeoutMs', type: 'number', label: '每段超时毫秒数', default: 180000, min: 30000, max: 300000, step: 1000 },
      { key: 'maxChars', type: 'number', label: '整篇最大正文长度', default: 30000, min: 1000, max: 200000, step: 1000 },
    ],
    capabilities: {
      settings: { read: true },
      credentials: { use: ['apiKey'] },
      narrative: { postprocess: true },
    },
  },
}

export async function activate(ctx) {
  const logger = ctx.logger.child('runtime')
  const runtime = createScriptRuntime(ctx, { logger })

  async function listRecords() {
    const records = await ctx.storage.records.list({ scope: SCRIPT_SCOPE, recordType: SCRIPT_RECORD_TYPE })
    return records.map(toScriptEntry)
  }

  async function getRecord(recordId) {
    const record = await ctx.storage.records.get(recordId)
    if (!record || record.recordType !== SCRIPT_RECORD_TYPE) throw new Error(`Script not found: ${recordId}`)
    return toScriptEntry(record)
  }

  async function saveScript(params) {
    const input = readObject(params, 'saveScript params')
    const name = readString(input.name, 'name', MAX_NAME_LENGTH)
    const source = readString(input.source, 'source', SCRIPT_SOURCE_MAX_BYTES)
    const runtimeKind = readRuntime(input.runtime)
    const description = readOptionalString(input.description, 'description', MAX_DESCRIPTION_LENGTH)
    const suggestedOrder = readOptionalInteger(input.suggestedOrder, 'suggestedOrder')
    const settings = normalizeScriptSettings(input.settings)
    const sourceSha256 = sha256(source)

    if (input.recordId === undefined) {
      const data = {
        schemaVersion: 1,
        name,
        ...(description === undefined ? {} : { description }),
        runtime: runtimeKind,
        source,
        sourceSha256,
        activeSourceSha256: '',
        enabled: false,
        capabilities: defaultScriptCapabilities(),
        settings,
        ...(suggestedOrder === undefined ? {} : { suggestedOrder }),
      }
      const record = await ctx.storage.records.create({ scope: SCRIPT_SCOPE, recordType: SCRIPT_RECORD_TYPE, data })
      await runtime.reconcile()
      return { script: publicScript(toScriptEntry(record), true) }
    }

    const recordId = readString(input.recordId, 'recordId')
    const expectedVersion = readInteger(input.expectedVersion, 'expectedVersion')
    const current = await getRecord(recordId)
    const data = {
      ...current.data,
      name,
      ...(description === undefined ? { description: undefined } : { description }),
      runtime: runtimeKind,
      source,
      sourceSha256,
      settings: input.settings === undefined ? current.data.settings : settings,
      ...(suggestedOrder === undefined ? {} : { suggestedOrder }),
    }
    if (description === undefined) delete data.description
    if (suggestedOrder === undefined) delete data.suggestedOrder
    const record = await ctx.storage.records.update({
      recordId,
      expectedVersion,
      scope: SCRIPT_SCOPE,
      recordType: SCRIPT_RECORD_TYPE,
      data,
    })
    await runtime.reconcile()
    return { script: publicScript(toScriptEntry(record), true) }
  }

  async function authorizeScript(params) {
    const input = readObject(params, 'authorizeScript params')
    const recordId = readString(input.recordId, 'recordId')
    const expectedVersion = readInteger(input.expectedVersion, 'expectedVersion')
    if (typeof input.enabled !== 'boolean') throw new Error('enabled must be a boolean')
    const capabilities = normalizeScriptCapabilities(input.capabilities)
    const current = await getRecord(recordId)
    const data = {
      ...current.data,
      enabled: input.enabled,
      capabilities,
      activeSourceSha256: input.enabled ? current.data.sourceSha256 : current.data.activeSourceSha256,
    }
    const record = await ctx.storage.records.update({
      recordId,
      expectedVersion,
      scope: SCRIPT_SCOPE,
      recordType: SCRIPT_RECORD_TYPE,
      data,
    })
    const runtimeStatus = await runtime.reconcile()
    return { script: publicScript(toScriptEntry(record), true), runtime: runtimeStatus }
  }

  async function deleteScript(params) {
    const input = readObject(params, 'deleteScript params')
    const recordId = readString(input.recordId, 'recordId')
    const expectedVersion = readInteger(input.expectedVersion, 'expectedVersion')
    await ctx.storage.records.delete({ recordId, expectedVersion })
    const runtimeStatus = await runtime.reconcile()
    return { deleted: true, recordId, runtime: runtimeStatus }
  }

  async function listScripts() {
    const entries = await listRecords()
    return { scripts: entries.map(entry => publicScript(entry, false)), runtime: runtime.listRuntime() }
  }

  async function getScript(params) {
    const input = readObject(params, 'getScript params')
    const entry = await getRecord(readString(input.recordId, 'recordId'))
    return { script: publicScript(entry, true) }
  }

  async function getScriptSettings(params) {
    const input = readObject(params, 'getScriptSettings params')
    const entry = await getRecord(readString(input.recordId, 'recordId'))
    return {
      settings: entry.data.settings,
      values: await readScriptSettingValues(ctx, entry.recordId, entry.data.settings),
      secrets: await readScriptSecretStatuses(ctx, entry.recordId, entry.data.settings),
    }
  }

  async function saveScriptSettings(params) {
    const input = readObject(params, 'saveScriptSettings params')
    const entry = await getRecord(readString(input.recordId, 'recordId'))
    const values = readObject(input.values, 'settings values')
    return {
      settings: entry.data.settings,
      values: await saveScriptSettingValues(ctx, entry.recordId, entry.data.settings, values),
      secrets: await readScriptSecretStatuses(ctx, entry.recordId, entry.data.settings),
    }
  }

  async function setScriptSecret(params) {
    const input = readObject(params, 'setScriptSecret params')
    const entry = await getRecord(readString(input.recordId, 'recordId'))
    const key = readString(input.key, 'secret key')
    if (!findSecretSetting(entry.data.settings, key)) throw new Error(`Secret setting is not declared: ${key}`)
    const value = readString(input.value, 'secret value')
    return {
      key,
      status: await ctx.credentials.set({
        key: scriptSettingCredentialKey(entry.recordId, key),
        scope: { kind: 'global' },
      }, value),
    }
  }

  async function removeScriptSecret(params) {
    const input = readObject(params, 'removeScriptSecret params')
    const entry = await getRecord(readString(input.recordId, 'recordId'))
    const key = readString(input.key, 'secret key')
    if (!findSecretSetting(entry.data.settings, key)) throw new Error(`Secret setting is not declared: ${key}`)
    return {
      key,
      status: await ctx.credentials.remove({
        key: scriptSettingCredentialKey(entry.recordId, key),
        scope: { kind: 'global' },
      }),
    }
  }

  async function installExampleScript(params) {
    const input = readObject(params, 'installExampleScript params')
    const exampleId = readString(input.exampleId, 'exampleId')
    const example = EXAMPLE_SCRIPTS[exampleId]
    if (!example) throw new Error(`Unknown example script: ${exampleId}`)
    const source = await readFile(example.sourceUrl, 'utf8')
    const data = {
      schemaVersion: 1,
      name: example.name,
      description: example.description,
      runtime: 'server',
      source,
      sourceSha256: sha256(source),
      activeSourceSha256: '',
      enabled: false,
      capabilities: normalizeScriptCapabilities(example.capabilities),
      settings: normalizeScriptSettings(example.settings),
    }
    const record = await ctx.storage.records.create({ scope: SCRIPT_SCOPE, recordType: SCRIPT_RECORD_TYPE, data })
    await runtime.reconcile()
    return { script: publicScript(toScriptEntry(record), true) }
  }

  async function listHooks(params) {
    const input = params === undefined || params === null ? {} : readObject(params, 'listHooks params')
    if (input.includeHandlers !== undefined && typeof input.includeHandlers !== 'boolean') throw new Error('includeHandlers must be a boolean')
    if (input.hookId !== undefined && typeof input.hookId !== 'string') throw new Error('hookId must be a string')
    return {
      hooks: await ctx.hooks.list({
        ...(input.hookId === undefined ? {} : { hookId: input.hookId }),
        ...(input.includeHandlers === undefined ? {} : { includeHandlers: input.includeHandlers }),
      }),
    }
  }

  async function listActiveScripts() {
    const entries = await listRecords()
    return {
      scripts: entries
        .filter(entry => entry.data.runtime !== 'server'
          && entry.data.enabled
          && entry.data.activeSourceSha256 === entry.data.sourceSha256
          && entry.data.source.trim())
        .map(entry => publicScript(entry, true)),
    }
  }

  async function listRuntime() {
    return { scripts: runtime.listRuntime() }
  }

  async function reconcileScripts() {
    return { scripts: await runtime.reconcile() }
  }

  ctx.rpc.register('js-extension-points.listScripts', listScripts)
  ctx.rpc.register('js-extension-points.getScript', getScript)
  ctx.rpc.register('js-extension-points.getScriptSettings', getScriptSettings)
  ctx.rpc.register('js-extension-points.saveScriptSettings', saveScriptSettings)
  ctx.rpc.register('js-extension-points.setScriptSecret', setScriptSecret)
  ctx.rpc.register('js-extension-points.removeScriptSecret', removeScriptSecret)
  ctx.rpc.register('js-extension-points.installExampleScript', installExampleScript)
  ctx.rpc.register('js-extension-points.listActiveScripts', listActiveScripts)
  ctx.rpc.register('js-extension-points.listHooks', listHooks)
  ctx.rpc.register('js-extension-points.saveScript', saveScript)
  ctx.rpc.register('js-extension-points.authorizeScript', authorizeScript)
  ctx.rpc.register('js-extension-points.deleteScript', deleteScript)
  ctx.rpc.register('js-extension-points.listRuntime', listRuntime)
  ctx.rpc.register('js-extension-points.reconcileScripts', reconcileScripts)

  ctx.agentTools.register('js-extension-points/list_scripts', async () => {
    const result = await listScripts()
    return { ok: true, scripts: result.scripts, runtime: result.runtime }
  }, {
    approve: async context => await context.requestUserApproval({
      title: '读取 JS 扩展脚本列表',
      message: '该只读工具会读取脚本名称、启用状态、源码哈希和运行状态。',
      severity: 'info',
      allowLabel: '允许读取',
      denyLabel: '取消',
    }),
  })

  ctx.agentTools.register('js-extension-points/save_script', async input => {
    const params = readObject(input.arguments, 'save_script arguments')
    const saved = await saveScript(params)
    return { ok: true, script: scriptSummary(saved.script) }
  }, {
    approve: async context => await context.requestUserApproval({
      title: '保存 JS 扩展脚本',
      message: `将保存脚本到 Extension Record。保存本身不会执行代码。\n\n${String(context.input.arguments?.name ?? '未命名脚本')}`,
      severity: 'warning',
      preview: typeof context.input.arguments?.source === 'string'
        ? { kind: 'text', title: String(context.input.arguments.name ?? 'JavaScript'), language: 'javascript', content: context.input.arguments.source }
        : undefined,
      allowLabel: '允许保存',
      denyLabel: '取消',
    }),
  })

  ctx.agentTools.register('js-extension-points/authorize_script', async input => {
    const params = readObject(input.arguments, 'authorize_script arguments')
    const authorized = await authorizeScript(params)
    return {
      ok: true,
      script: scriptSummary(authorized.script),
      runtime: authorized.runtime.filter(item => item.recordId === authorized.script.recordId),
    }
  }, {
    approve: async context => await context.requestUserApproval({
      title: context.input.arguments?.enabled === false ? '停用 JS 扩展脚本' : '启用并执行 JS 扩展脚本',
      message: context.input.arguments?.enabled === false
        ? '该操作会释放当前脚本运行实例。'
        : '该操作会采用指定 Record revision 并以受信任本地 Node.js 代码执行。请确认脚本、源码哈希和脚本级能力。',
      severity: 'danger',
      preview: { kind: 'json', title: '执行参数', value: context.input.arguments ?? null },
      allowLabel: context.input.arguments?.enabled === false ? '允许停用' : '允许执行',
      denyLabel: '取消',
    }),
  })

  ctx.lifecycle.onDispose(() => runtime.stopAll())

  try {
    await runtime.reconcile()
  } catch (error) {
    ctx.diagnostics.report({
      severity: 'error',
      code: 'js-extension-points.runtime.initialize_failed',
      message: `Server Script runtime initialization failed: ${error instanceof Error ? error.message : String(error)}`,
      source: 'js-extension-points',
    })
  }
}

function scriptSummary(script) {
  const { source: _source, ...summary } = script
  return summary
}

function publicScript(entry, includeSource) {
  const data = normalizeScriptData(entry.data)
  return {
    recordId: entry.recordId,
    recordVersion: entry.version,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    name: data.name,
    ...(data.description === undefined ? {} : { description: data.description }),
    runtime: data.runtime,
    ...(includeSource ? { source: data.source } : {}),
    sourceSha256: data.sourceSha256,
    activeSourceSha256: data.activeSourceSha256,
    enabled: data.enabled,
    capabilities: data.capabilities,
    settings: data.settings,
    ...(data.suggestedOrder === undefined ? {} : { suggestedOrder: data.suggestedOrder }),
  }
}

function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function readObject(value, label) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${label} must be an object`)
  return value
}

function readString(value, label, maxLength = Infinity) {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength) throw new Error(`${label} must be a non-empty string with at most ${maxLength} characters`)
  return value
}

function readOptionalString(value, label, maxLength) {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length > maxLength) throw new Error(`${label} must be a string with at most ${maxLength} characters`)
  return value
}

function readRuntime(value) {
  if (typeof value !== 'string' || !SCRIPT_RUNTIMES.has(value)) throw new Error(`runtime is invalid: ${String(value)}`)
  return value
}

function readInteger(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) throw new Error(`${label} must be a non-negative integer`)
  return value
}

function readOptionalInteger(value, label) {
  if (value === undefined) return undefined
  return readInteger(value, label)
}
