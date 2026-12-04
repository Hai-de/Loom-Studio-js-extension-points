import { randomSafeId } from './capabilities.js'

export const SCRIPT_SETTING_TYPES = ['text', 'number', 'boolean', 'secret']
export const SCRIPT_SETTING_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/
const MAX_SETTINGS = 32

export function normalizeScriptSettings(value) {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > MAX_SETTINGS) throw new Error(`settings must be an array with at most ${MAX_SETTINGS} entries`)
  const keys = new Set()
  return value.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(`settings[${index}] must be an object`)
    if (typeof item.key !== 'string' || !SCRIPT_SETTING_KEY_PATTERN.test(item.key)) throw new Error(`settings[${index}].key is invalid`)
    if (keys.has(item.key)) throw new Error(`settings key is duplicated: ${item.key}`)
    keys.add(item.key)
    if (!SCRIPT_SETTING_TYPES.includes(item.type)) throw new Error(`settings[${index}].type is invalid`)
    if (typeof item.label !== 'string' || !item.label.trim() || item.label.length > 255) throw new Error(`settings[${index}].label is invalid`)
    const common = {
      key: item.key,
      type: item.type,
      label: item.label,
      ...(item.description === undefined ? {} : { description: readText(item.description, `settings[${index}].description`, 1024) }),
    }
    if (item.type === 'secret') {
      return {
        ...common,
        ...(item.placeholder === undefined ? {} : { placeholder: readText(item.placeholder, `settings[${index}].placeholder`, 512) }),
        ...(item.required === undefined ? {} : { required: readBoolean(item.required, `settings[${index}].required`) }),
      }
    }
    if (item.type === 'boolean') {
      return { ...common, ...(item.default === undefined ? {} : { default: readBoolean(item.default, `settings[${index}].default`) }) }
    }
    if (item.type === 'number') {
      const min = readOptionalNumber(item.min, `settings[${index}].min`)
      const max = readOptionalNumber(item.max, `settings[${index}].max`)
      const step = readOptionalNumber(item.step, `settings[${index}].step`)
      if (min !== undefined && max !== undefined && min > max) throw new Error(`settings[${index}] number range is invalid`)
      if (step !== undefined && step <= 0) throw new Error(`settings[${index}].step must be positive`)
      const fallback = item.default === undefined ? undefined : readNumber(item.default, `settings[${index}].default`)
      if (fallback !== undefined && ((min !== undefined && fallback < min) || (max !== undefined && fallback > max))) {
        throw new Error(`settings[${index}] default is outside its range`)
      }
      return {
        ...common,
        ...(fallback === undefined ? {} : { default: fallback }),
        ...(min === undefined ? {} : { min }),
        ...(max === undefined ? {} : { max }),
        ...(step === undefined ? {} : { step }),
      }
    }
    const fallback = item.default === undefined ? undefined : readText(item.default, `settings[${index}].default`, 4096, true)
    const minLength = readOptionalNonNegativeInteger(item.minLength, `settings[${index}].minLength`)
    const maxLength = readOptionalNonNegativeInteger(item.maxLength, `settings[${index}].maxLength`)
    if (minLength !== undefined && maxLength !== undefined && minLength > maxLength) throw new Error(`settings[${index}] text length range is invalid`)
    if (fallback !== undefined && ((minLength !== undefined && fallback.length < minLength) || (maxLength !== undefined && fallback.length > maxLength))) {
      throw new Error(`settings[${index}] default text length is invalid`)
    }
    return {
      ...common,
      ...(fallback === undefined ? {} : { default: fallback }),
      ...(item.placeholder === undefined ? {} : { placeholder: readText(item.placeholder, `settings[${index}].placeholder`, 512) }),
      ...(item.required === undefined ? {} : { required: readBoolean(item.required, `settings[${index}].required`) }),
      ...(minLength === undefined ? {} : { minLength }),
      ...(maxLength === undefined ? {} : { maxLength }),
    }
  })
}

export function scriptSettingConfigKey(recordId, key) {
  return `script.${randomSafeId(recordId)}.${key}`
}

export function scriptSettingCredentialKey(recordId, key) {
  return `script.${randomSafeId(recordId)}.${key}`
}

export function findSecretSetting(settings, key) {
  const setting = settings.find(item => item.key === key)
  return setting?.type === 'secret' ? setting : undefined
}

export async function readScriptSettingValues(ctx, recordId, settings) {
  const values = {}
  for (const setting of settings) {
    if (setting.type === 'secret') continue
    const entry = await ctx.storage.configs.get({ scope: { kind: 'global' }, key: scriptSettingConfigKey(recordId, setting.key) })
    if (entry && validateSettingValue(setting, entry.value)) {
      values[setting.key] = structuredClone(entry.value)
    } else if ('default' in setting) {
      values[setting.key] = structuredClone(setting.default)
    }
  }
  return values
}

export async function saveScriptSettingValues(ctx, recordId, settings, values) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('settings values must be an object')
  const known = new Map(settings.filter(setting => setting.type !== 'secret').map(setting => [setting.key, setting]))
  for (const [key, value] of Object.entries(values)) {
    const setting = known.get(key)
    if (!setting) throw new Error(`Unknown or non-editable script setting: ${key}`)
    if (!validateSettingValue(setting, value)) throw new Error(`Script setting value is invalid: ${key}`)
    const input = { scope: { kind: 'global' }, key: scriptSettingConfigKey(recordId, key), value }
    const existing = await ctx.storage.configs.get({ scope: input.scope, key: input.key })
    await ctx.storage.configs.upsert({
      ...input,
      ...(existing ? { expectedVersion: existing.version } : {}),
    })
  }
  return await readScriptSettingValues(ctx, recordId, settings)
}

export async function readScriptSecretStatuses(ctx, recordId, settings) {
  const statuses = {}
  for (const setting of settings) {
    if (setting.type !== 'secret') continue
    try {
      statuses[setting.key] = await ctx.credentials.status({ key: scriptSettingCredentialKey(recordId, setting.key), scope: { kind: 'global' } })
    } catch (error) {
      statuses[setting.key] = {
        configured: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }
  return statuses
}

export function validateSettingValue(setting, value) {
  if (setting.type === 'boolean') return typeof value === 'boolean'
  if (setting.type === 'number') {
    return typeof value === 'number' && Number.isFinite(value)
      && (setting.min === undefined || value >= setting.min)
      && (setting.max === undefined || value <= setting.max)
  }
  if (setting.type === 'text') {
    return typeof value === 'string'
      && (!setting.required || value.trim().length > 0)
      && (setting.minLength === undefined || value.length >= setting.minLength)
      && (setting.maxLength === undefined || value.length <= setting.maxLength)
  }
  return false
}

function readText(value, label, maxLength, allowEmpty = false) {
  if (typeof value !== 'string' || value.length > maxLength || (!allowEmpty && !value.trim())) throw new Error(`${label} is invalid`)
  return value
}

function readBoolean(value, label) {
  if (typeof value !== 'boolean') throw new Error(`${label} must be a boolean`)
  return value
}

function readNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${label} must be a finite number`)
  return value
}

function readOptionalNumber(value, label) {
  return value === undefined ? undefined : readNumber(value, label)
}

function readOptionalNonNegativeInteger(value, label) {
  if (value === undefined) return undefined
  if (!Number.isInteger(value) || value < 0) throw new Error(`${label} must be a non-negative integer`)
  return value
}
