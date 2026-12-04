import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createScriptBundle, readScriptBundle } from '../lib/script-bundle.js'

test('creates and reads portable script bundles', () => {
  const script = {
    name: 'Portable',
    runtime: 'server',
    source: 'export async function activate() {}',
    capabilities: { narrative: { postprocess: false } },
    settings: [],
  }
  const bundle = createScriptBundle(script, '2026-12-05T00:00:00.000Z')
  assert.deepEqual(bundle, {
    format: 'loom-js-extension-script',
    formatVersion: 1,
    exportedAt: '2026-12-05T00:00:00.000Z',
    script,
  })
  assert.equal(readScriptBundle(bundle), script)
  assert.throws(() => readScriptBundle({ ...bundle, format: 'other' }), /不支持的脚本文件格式/)
  assert.throws(() => readScriptBundle({ ...bundle, formatVersion: 2 }), /不支持的脚本文件版本/)
  assert.throws(() => readScriptBundle({ ...bundle, script: undefined }), /缺少 script/)
})
