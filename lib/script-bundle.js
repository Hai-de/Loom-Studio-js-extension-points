export const SCRIPT_BUNDLE_FORMAT = 'loom-js-extension-script'
export const SCRIPT_BUNDLE_FORMAT_VERSION = 1

export function createScriptBundle(script, exportedAt = new Date().toISOString()) {
  return {
    format: SCRIPT_BUNDLE_FORMAT,
    formatVersion: SCRIPT_BUNDLE_FORMAT_VERSION,
    exportedAt,
    script,
  }
}

export function readScriptBundle(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('脚本文件必须是 JSON 对象')
  if (value.format !== SCRIPT_BUNDLE_FORMAT) throw new Error('不支持的脚本文件格式')
  if (value.formatVersion !== SCRIPT_BUNDLE_FORMAT_VERSION) throw new Error(`不支持的脚本文件版本：${String(value.formatVersion)}`)
  const script = value.script
  if (!script || typeof script !== 'object' || Array.isArray(script)) throw new Error('脚本文件缺少 script 对象')
  return script
}
