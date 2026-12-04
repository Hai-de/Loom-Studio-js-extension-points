export const SCRIPT_RECORD_TYPE = 'js-extension-points.script.v1'
export const SCRIPT_SCOPE = { kind: 'global' }
export const SCRIPT_SOURCE_MAX_BYTES = 262_144
export const SCRIPT_HOOK_MAX_SELECTORS = 64
export const SCRIPT_HOOK_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
export const HOOK_ID_PATTERN = /^[a-z][a-z0-9]*(?:[.-][A-Za-z0-9]+)+$/
export const HOOK_SELECTOR_PATTERN = /^(?:\*|[a-z][a-z0-9]*(?:[.-][A-Za-z0-9]+)*(?:\.\*)?)$/

export function defaultScriptCapabilities() {
  return {
    hooks: {
      handle: [],
      define: [],
      invoke: [],
    },
    records: { read: false, write: false },
    configs: { read: false, write: false },
    state: { read: false, subscribe: false, write: false },
    history: { read: false },
    settings: { read: false },
    credentials: { use: [] },
    narrative: { postprocess: false },
  }
}

export function normalizeScriptCapabilities(value) {
  const input = value === undefined ? {} : asRecord(value, 'Script capabilities')
  const hooks = input.hooks === undefined ? {} : asRecord(input.hooks, 'Script capabilities.hooks')
  return {
    hooks: {
      handle: readHookSelectors(hooks.handle, 'Script capabilities.hooks.handle'),
      define: readHookSelectors(hooks.define, 'Script capabilities.hooks.define'),
      invoke: readHookSelectors(hooks.invoke, 'Script capabilities.hooks.invoke'),
    },
    records: readBooleanGroup(input.records, ['read', 'write'], 'Script capabilities.records'),
    configs: readBooleanGroup(input.configs, ['read', 'write'], 'Script capabilities.configs'),
    state: readBooleanGroup(input.state, ['read', 'subscribe', 'write'], 'Script capabilities.state'),
    history: readBooleanGroup(input.history, ['read'], 'Script capabilities.history'),
    settings: readBooleanGroup(input.settings, ['read'], 'Script capabilities.settings'),
    credentials: { use: readStringArray(input.credentials?.use, 'Script capabilities.credentials.use') },
    narrative: readBooleanGroup(input.narrative, ['postprocess'], 'Script capabilities.narrative'),
  }
}

export function matchesHookSelector(selector, hookId) {
  if (selector === '*') return true
  if (selector.endsWith('.*')) return hookId.startsWith(selector.slice(0, -1))
  return selector === hookId
}

export function hasHookSelector(selectors, hookId) {
  return selectors.some(selector => matchesHookSelector(selector, hookId))
}

export function assertHookSelector(selector, label = 'Hook selector') {
  if (typeof selector !== 'string' || !HOOK_SELECTOR_PATTERN.test(selector)) {
    throw new Error(`${label} is invalid: ${String(selector)}`)
  }
}

export function scriptCapability(capabilities, group, action) {
  const value = capabilities?.[group]?.[action]
  if (value !== true) throw Object.assign(new Error(`Script capability is not granted: ${group}.${action}`), { code: 'script.capability_denied' })
}

export function scriptLogNamespace(recordId) {
  const token = String(recordId).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'unknown'
  return `script.${token}`
}

export function randomSafeId(value) {
  const slug = String(value).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'script'
  return slug
}

function readHookSelectors(value, label) {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > SCRIPT_HOOK_MAX_SELECTORS) throw new Error(`${label} must be a bounded array`)
  const selectors = []
  for (const selector of value) {
    if (typeof selector !== 'string' || !HOOK_SELECTOR_PATTERN.test(selector)) throw new Error(`${label} contains an invalid selector: ${String(selector)}`)
    selectors.push(selector)
  }
  return [...new Set(selectors)]
}

function readStringArray(value, label) {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 64) throw new Error(`${label} must be a bounded array`)
  const output = []
  for (const item of value) {
    if (typeof item !== 'string' || !/^(?:\*|[A-Za-z][A-Za-z0-9._-]{0,63})$/.test(item)) throw new Error(`${label} contains an invalid key: ${String(item)}`)
    output.push(item)
  }
  return [...new Set(output)]
}

function readBooleanGroup(value, keys, label) {
  const input = value === undefined ? {} : asRecord(value, label)
  const result = {}
  for (const key of keys) {
    if (input[key] !== undefined && typeof input[key] !== 'boolean') throw new Error(`${label}.${key} must be a boolean`)
    result[key] = input[key] === true
  }
  return result
}

function asRecord(value, label) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${label} must be an object`)
  return value
}
