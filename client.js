/* global Blob, document, URL, window */
import { createClientScriptRuntime } from './lib/client-script-runtime.js'
import { createScriptBundle } from './lib/script-bundle.js'

function safeFileName(value) {
  const name = String(value).trim().replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').replace(/[. ]+$/g, '').slice(0, 100)
  return name || 'script'
}

const rendererDefinition = {
  id: 'scripts',
  name: 'JS Extension Points',
  surface: 'shell.workspace-panel',
  instanceScope: 'workspace',
  adapter: 'shadow',
  fallback: 'hidden',
}

const defaultCapabilities = {
  hooks: {
    handle: ['loom.*'],
    define: ['js-extension-points.user.*'],
    invoke: ['js-extension-points.*'],
  },
  records: { read: false, write: false },
  configs: { read: false, write: false },
  state: { read: false, subscribe: false, write: false },
  history: { read: false },
  settings: { read: true },
  credentials: { use: [] },
  narrative: { postprocess: false },
}

const MAX_IMPORT_BYTES = 2_000_000

const defaultSource = `export async function activate(api) {
  const handle = await api.hooks.register({
    hookId: 'loom.extension.activated',
    version: 1,
    key: 'my-observer',
    async handler(payload, context) {
      api.logger.info('Extension activated', {
        event: 'my.hook.observed',
        data: payload,
      })
    },
  })

  return {
    dispose: () => handle.dispose(),
  }
}
`

export function activate(ctx) {
  const scriptRuntime = createClientScriptRuntime(ctx)
  const registration = ctx.renderers.register(rendererDefinition, {
    mount(root) {
      const doc = root.ownerDocument ?? document
      const state = {
        scripts: [],
        runtime: [],
        selected: undefined,
        entry: undefined,
        settings: [],
        settingsValues: {},
        secretStatuses: {},
        settingControls: new Map(),
        busy: false,
      }

      const style = doc.createElement('style')
      style.textContent = `
        :host { display: flex !important; height: 100%; min-width: 0; min-height: 0; color: var(--loom-color-text); font-family: var(--loom-font-family-sans); }
        [data-loom-renderer-shadow-root] { display: flex; flex: 1; min-width: 0; min-height: 0; }
        .shell { display: grid; flex: 1; gap: 14px; padding: 18px; box-sizing: border-box; min-width: 0; min-height: 100%; pointer-events: auto; }
        .header, .actions, .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
        .header { justify-content: space-between; }
        h2, h3, p { margin: 0; }
        h2 { font-size: var(--loom-font-size-4); }
        h3 { font-size: var(--loom-font-size-2); }
        small, .meta { color: var(--loom-color-text-muted); font-size: var(--loom-font-size-1); }
        .layout { display: grid; grid-template-columns: minmax(190px, 250px) minmax(0, 1fr); gap: 14px; min-height: 0; }
        .list { display: grid; gap: 6px; align-content: start; }
        .script { text-align: left; border: 1px solid var(--loom-color-border); background: var(--loom-color-surface); color: inherit; border-radius: var(--loom-radius-control); padding: 8px 10px; cursor: pointer; }
        .script[aria-current="true"] { border-color: var(--loom-color-accent); background: var(--loom-color-accent-soft); }
        .script strong, .script small { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .editor { display: grid; gap: 10px; min-width: 0; }
        label { display: grid; gap: 4px; font-size: var(--loom-font-size-1); }
        input, textarea, select { box-sizing: border-box; width: 100%; border: 1px solid var(--loom-color-border); border-radius: var(--loom-radius-control); background: var(--loom-color-surface-inset); color: inherit; padding: 7px 9px; font: inherit; }
        textarea { resize: vertical; }
        textarea.source { min-height: 300px; font-family: var(--loom-font-family-mono); font-size: 12px; line-height: 1.45; tab-size: 2; }
        textarea.capabilities { min-height: 150px; font-family: var(--loom-font-family-mono); font-size: 11px; line-height: 1.4; }
        pre.hooks { margin: 0; max-height: 260px; overflow: auto; white-space: pre-wrap; border: 1px solid var(--loom-color-border); border-radius: var(--loom-radius-control); background: var(--loom-color-surface-inset); padding: 9px; font-family: var(--loom-font-family-mono); font-size: 11px; line-height: 1.4; }
        button { border: 1px solid var(--loom-color-border); border-radius: var(--loom-radius-control); background: var(--loom-color-surface); color: inherit; padding: 6px 10px; cursor: pointer; }
        button.primary { border-color: var(--loom-color-accent); background: var(--loom-color-accent); color: var(--loom-color-accent-foreground); }
        button.danger { color: var(--loom-color-danger); }
        button:disabled { cursor: not-allowed; opacity: .55; }
        .status { border-radius: var(--loom-radius-control); padding: 8px 10px; background: var(--loom-color-surface-subtle); min-height: 1.4em; white-space: pre-wrap; }
        .status[data-error="true"] { color: var(--loom-color-danger); }
        .empty { color: var(--loom-color-text-muted); padding: 12px 0; }
        .settings { display: grid; gap: 8px; border: 1px solid var(--loom-color-border); border-radius: var(--loom-radius-control); padding: 10px; }
        .settings .setting-secret { display: flex; gap: 6px; align-items: center; }
        .settings .setting-secret input { flex: 1; }
        .settings .setting-status { font-size: var(--loom-font-size-1); color: var(--loom-color-text-muted); }
        @media (max-width: 760px) { .layout { grid-template-columns: 1fr; } textarea.source { min-height: 220px; } }
      `

      const shell = doc.createElement('section')
      shell.className = 'shell'
      const header = doc.createElement('header')
      header.className = 'header'
      const heading = doc.createElement('div')
      const title = doc.createElement('h2')
      title.textContent = 'JS Extension Points'
      const subtitle = doc.createElement('small')
      subtitle.textContent = '可信本地 Server / Client / Client Worker 脚本。保存不会执行；启用前必须确认源码哈希与能力。'
      heading.append(title, subtitle)
      const headerActions = doc.createElement('div')
      headerActions.className = 'actions'
      const newButton = button('新建', () => newScript())
      const importInput = doc.createElement('input')
      importInput.type = 'file'
      importInput.accept = '.loom-script.json,application/json,.json'
      importInput.hidden = true
      importInput.addEventListener('change', () => { void runAction(importScriptFile) })
      const importButton = button('导入文件', () => importInput.click())
      const exportButton = button('导出文件', () => runAction(exportScript))
      const refreshButton = button('刷新', () => runAction(loadScripts))
      headerActions.append(newButton, importButton, exportButton, refreshButton)
      header.append(heading, headerActions)

      const layout = doc.createElement('div')
      layout.className = 'layout'
      const list = doc.createElement('div')
      list.className = 'list'
      const editor = doc.createElement('div')
      editor.className = 'editor'

      const nameLabel = doc.createElement('label')
      nameLabel.textContent = '名称'
      const nameInput = doc.createElement('input')
      nameInput.placeholder = '脚本名称'
      nameLabel.append(nameInput)

      const runtimeLabel = doc.createElement('label')
      runtimeLabel.textContent = '运行环境'
      const runtimeInput = doc.createElement('select')
      for (const [value, label] of [['server', 'Server（Node.js）'], ['client', 'Client（同源浏览器）'], ['client-worker', 'Client Worker（线程隔离）']]) {
        const option = doc.createElement('option')
        option.value = value
        option.textContent = label
        runtimeInput.append(option)
      }
      runtimeLabel.append(runtimeInput)

      const sourceLabel = doc.createElement('label')
      sourceLabel.textContent = 'JavaScript 源码'
      const sourceInput = doc.createElement('textarea')
      sourceInput.className = 'source'
      sourceInput.spellcheck = false
      sourceLabel.append(sourceInput)

      const capabilitiesLabel = doc.createElement('label')
      capabilitiesLabel.textContent = '脚本级能力（JSON）'
      const capabilitiesInput = doc.createElement('textarea')
      capabilitiesInput.className = 'capabilities'
      capabilitiesInput.spellcheck = false
      capabilitiesLabel.append(capabilitiesInput)

      const settingsSchemaLabel = doc.createElement('label')
      settingsSchemaLabel.textContent = '脚本设置 Schema（JSON）'
      const settingsSchemaInput = doc.createElement('textarea')
      settingsSchemaInput.className = 'capabilities'
      settingsSchemaInput.spellcheck = false
      settingsSchemaLabel.append(settingsSchemaInput)

      const settingsValues = doc.createElement('div')
      settingsValues.className = 'settings'
      const settingsStatus = doc.createElement('div')
      settingsStatus.className = 'status'
      settingsStatus.setAttribute('role', 'status')

      const actions = doc.createElement('div')
      actions.className = 'actions'
      const saveButton = button('保存源码', () => runAction(saveScript), 'primary')
      const enableButton = button('启用并执行', () => runAction(enableScript), 'primary')
      const disableButton = button('停用', () => runAction(disableScript))
      const deleteButton = button('删除', () => runAction(deleteScript), 'danger')
      const reconcileButton = button('重载运行时', () => runAction(reconcileRuntime))
      const hooksButton = button('查看 Hook 注册表', () => runAction(listHooks))
      const saveSettingsButton = button('保存设置值', () => runAction(saveSettings))
      actions.append(saveButton, enableButton, disableButton, saveSettingsButton, reconcileButton, hooksButton, deleteButton)

      const status = doc.createElement('div')
      status.className = 'status'
      status.setAttribute('role', 'status')
      const hooksOutput = doc.createElement('pre')
      hooksOutput.className = 'hooks'
      hooksOutput.hidden = true

      editor.append(nameLabel, runtimeLabel, sourceLabel, capabilitiesLabel, settingsSchemaLabel, settingsValues, settingsStatus, status, actions, hooksOutput)
      layout.append(list, editor)
      shell.append(header, layout, importInput)
      root.append(style, shell)

      function button(label, action, className = '') {
        const element = doc.createElement('button')
        element.type = 'button'
        element.textContent = label
        if (className) element.className = className
        element.addEventListener('click', action)
        return element
      }

      function updateControls() {
        const busy = state.busy
        newButton.disabled = busy
        importButton.disabled = busy
        exportButton.disabled = busy
        refreshButton.disabled = busy
        saveButton.disabled = busy
        enableButton.disabled = busy || !state.entry
        disableButton.disabled = busy || !state.entry
        saveSettingsButton.disabled = busy || !state.entry || state.settings.length === 0
        deleteButton.disabled = busy || !state.entry
        reconcileButton.disabled = busy
        hooksButton.disabled = busy
        nameInput.disabled = busy
        runtimeInput.disabled = busy
        sourceInput.disabled = busy
        capabilitiesInput.disabled = busy
        settingsSchemaInput.disabled = busy
      }

      function setBusy(value) {
        state.busy = value
        updateControls()
      }

      function setStatus(message, error = false) {
        status.textContent = message
        status.dataset.error = error ? 'true' : 'false'
      }

      function withTimeout(promise, timeoutMs = 20_000) {
        let timer
        return Promise.race([
          promise,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('JS Extension Points 请求超时，请检查 Server 模块和扩展日志')), timeoutMs)
          }),
        ]).finally(() => {
          if (timer !== undefined) clearTimeout(timer)
        })
      }

      async function runAction(action) {
        if (state.busy) return
        setBusy(true)
        setStatus('处理中…')
        try {
          await withTimeout(Promise.resolve().then(action))
        } catch (error) {
          setStatus(error instanceof Error ? error.message : String(error), true)
        } finally {
          setBusy(false)
        }
      }

      async function loadInitial() {
        try {
          await withTimeout(loadScripts())
        } catch (error) {
          setStatus(error instanceof Error ? error.message : String(error), true)
        }
      }

      function runtimeFor(recordId) {
        return scriptRuntime.listRuntime().find(item => item.recordId === recordId)
          ?? state.runtime.find(item => item.recordId === recordId)
      }

      async function reconcileLocalRuntime() {
        try {
          return await scriptRuntime.reconcile()
        } catch (error) {
          ctx.logger.warn('Client script runtime reconciliation failed', {
            event: 'script.runtime_reconcile_failed',
            data: { message: error instanceof Error ? error.message : String(error) },
          })
          return scriptRuntime.listRuntime()
        }
      }

      function renderList() {
        list.replaceChildren()
        if (state.scripts.length === 0) {
          const empty = doc.createElement('p')
          empty.className = 'empty'
          empty.textContent = '还没有脚本。点击“新建”开始。'
          list.append(empty)
          return
        }
        for (const script of state.scripts) {
          const item = doc.createElement('button')
          item.type = 'button'
          item.className = 'script'
          item.setAttribute('aria-current', String(script.recordId === state.selected))
          const name = doc.createElement('strong')
          name.textContent = script.name
          const meta = doc.createElement('small')
          const runtime = runtimeFor(script.recordId)
          meta.textContent = `${script.enabled ? '已启用' : '未启用'} · ${runtime?.state ?? 'stopped'} · v${script.recordVersion}`
          item.append(name, meta)
          item.addEventListener('click', () => runAction(() => selectScript(script.recordId)))
          list.append(item)
        }
      }

      async function loadScripts() {
        const result = await ctx.rpc.call('js-extension-points.listScripts')
        state.scripts = Array.isArray(result?.scripts) ? result.scripts : []
        state.runtime = Array.isArray(result?.runtime) ? result.runtime : []
        if (state.selected && !state.scripts.some(script => script.recordId === state.selected)) clearEditor()
        renderList()
      }

      async function selectScript(recordId) {
        const result = await ctx.rpc.call('js-extension-points.getScript', { recordId })
        state.selected = recordId
        state.entry = result.script
        nameInput.value = result.script.name
        runtimeInput.value = result.script.runtime
        sourceInput.value = result.script.source
        capabilitiesInput.value = JSON.stringify(result.script.capabilities, null, 2)
        settingsSchemaInput.value = JSON.stringify(result.script.settings ?? [], null, 2)
        await loadSettings(recordId)
        setStatus(`已加载 ${result.script.name} · v${result.script.recordVersion}\n源码哈希 ${result.script.sourceSha256}`)
        updateControls()
        renderList()
      }

      function newScript() {
        state.selected = undefined
        state.entry = undefined
        nameInput.value = '未命名脚本'
        runtimeInput.value = 'server'
        sourceInput.value = defaultSource
        capabilitiesInput.value = JSON.stringify(defaultCapabilities, null, 2)
        settingsSchemaInput.value = '[]'
        state.settings = []
        state.settingsValues = {}
        state.secretStatuses = {}
        renderSettings()
        updateControls()
        setStatus('新脚本尚未保存。保存只写入 Record，不会执行。')
        renderList()
      }

      function parseCapabilities() {
        const value = JSON.parse(capabilitiesInput.value)
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('脚本级能力必须是 JSON 对象')
        return value
      }

      function parseSettingsSchema() {
        const value = JSON.parse(settingsSchemaInput.value)
        if (!Array.isArray(value)) throw new Error('脚本设置 Schema 必须是 JSON 数组')
        return value
      }

      async function loadSettings(recordId) {
        const result = await ctx.rpc.call('js-extension-points.getScriptSettings', { recordId })
        state.settings = Array.isArray(result?.settings) ? result.settings : []
        state.settingsValues = result?.values && typeof result.values === 'object' ? result.values : {}
        state.secretStatuses = result?.secrets && typeof result.secrets === 'object' ? result.secrets : {}
        renderSettings()
        updateControls()
      }

      function renderSettings() {
        state.settingControls.clear()
        settingsValues.replaceChildren()
        if (!state.settings.length) {
          const empty = doc.createElement('p')
          empty.className = 'empty'
          empty.textContent = '该脚本没有声明设置项。'
          settingsValues.append(empty)
          return
        }
        for (const setting of state.settings) {
          const row = doc.createElement('label')
          row.textContent = setting.label
          if (setting.description) {
            const description = doc.createElement('small')
            description.textContent = setting.description
            row.append(description)
          }
          if (setting.type === 'secret') {
            const status = state.secretStatuses[setting.key]
            const secretRow = doc.createElement('div')
            secretRow.className = 'setting-secret'
            const input = doc.createElement('input')
            input.type = 'password'
            input.placeholder = setting.placeholder ?? (status?.configured ? '已配置，输入新值可替换' : '未配置')
            const setButton = button('保存密钥', () => runAction(() => setSecret(setting.key, input.value)))
            const clearButton = button('清除', () => runAction(() => removeSecret(setting.key)))
            clearButton.disabled = !status?.configured
            secretRow.append(input, setButton, clearButton)
            const statusText = doc.createElement('span')
            statusText.className = 'setting-status'
            statusText.textContent = status?.configured ? `已配置${status.updatedAt ? ` · ${status.updatedAt}` : ''}` : (status?.error ?? '未配置')
            row.append(secretRow, statusText)
            settingsValues.append(row)
            continue
          }
          let input
          if (setting.type === 'boolean') {
            input = doc.createElement('input')
            input.type = 'checkbox'
            input.checked = state.settingsValues[setting.key] === true || (state.settingsValues[setting.key] === undefined && setting.default === true)
          } else {
            input = doc.createElement('input')
            input.type = setting.type === 'number' ? 'number' : 'text'
            if (setting.type === 'number') {
              if (setting.min !== undefined) input.min = String(setting.min)
              if (setting.max !== undefined) input.max = String(setting.max)
              if (setting.step !== undefined) input.step = String(setting.step)
            }
            if (setting.placeholder) input.placeholder = setting.placeholder
            const current = state.settingsValues[setting.key] ?? setting.default ?? ''
            input.value = String(current)
          }
          input.dataset.settingKey = setting.key
          input.dataset.settingType = setting.type
          state.settingControls.set(setting.key, input)
          row.append(input)
          settingsValues.append(row)
        }
      }

      async function saveSettings() {
        if (!state.entry) throw new Error('请先保存脚本，再保存设置值')
        const values = {}
        for (const setting of state.settings) {
          if (setting.type === 'secret') continue
          const control = state.settingControls.get(setting.key)
          if (!control) continue
          if (setting.type === 'boolean') values[setting.key] = control.checked
          else if (setting.type === 'number') {
            if (control.value.trim()) values[setting.key] = Number(control.value)
          } else values[setting.key] = control.value
        }
        const result = await ctx.rpc.call('js-extension-points.saveScriptSettings', {
          recordId: state.entry.recordId,
          values,
        })
        state.settingsValues = result?.values ?? values
        state.secretStatuses = result?.secrets ?? state.secretStatuses
        renderSettings()
        settingsStatus.textContent = '设置值已保存。'
      }

      async function setSecret(key, value) {
        if (!state.entry) throw new Error('请先保存脚本')
        if (!value.trim()) throw new Error('Secret 不能为空')
        await ctx.rpc.call('js-extension-points.setScriptSecret', {
          recordId: state.entry.recordId,
          key,
          value,
        })
        await loadSettings(state.entry.recordId)
        settingsStatus.textContent = `Secret 已保存：${key}`
      }

      async function removeSecret(key) {
        if (!state.entry) throw new Error('请先保存脚本')
        await ctx.rpc.call('js-extension-points.removeScriptSecret', {
          recordId: state.entry.recordId,
          key,
        })
        await loadSettings(state.entry.recordId)
        settingsStatus.textContent = `Secret 已清除：${key}`
      }

      async function importScriptFile() {
        const file = importInput.files?.[0]
        try {
          if (!file) throw new Error('请选择要导入的脚本文件')
          if (file.size > MAX_IMPORT_BYTES) throw new Error(`脚本文件过大，最大允许 ${MAX_IMPORT_BYTES} 字节`)
          let bundle
          try {
            bundle = JSON.parse(await file.text())
          } catch (error) {
            throw new Error(`脚本文件不是有效 JSON：${error instanceof Error ? error.message : String(error)}`)
          }
          const result = await ctx.rpc.call('js-extension-points.importScript', { bundle })
          state.entry = result.script
          state.selected = result.script.recordId
          await loadScripts()
          await selectScript(result.script.recordId)
          setStatus(`已导入 ${file.name}，但尚未执行。导入文件不会自动运行代码；请检查源码、能力与设置，确认后再点击“启用并执行”。`)
        } finally {
          importInput.value = ''
        }
      }

      function currentBundle(name) {
        if (!sourceInput.value.trim()) throw new Error('脚本源码为空，无法导出')
        return createScriptBundle({
          name,
          ...(state.entry?.description === undefined ? {} : { description: state.entry.description }),
          runtime: runtimeInput.value,
          source: sourceInput.value,
          capabilities: parseCapabilities(),
          settings: parseSettingsSchema(),
          ...(state.entry?.suggestedOrder === undefined ? {} : { suggestedOrder: state.entry.suggestedOrder }),
        })
      }

      async function exportScript() {
        const name = nameInput.value.trim() || state.entry?.name || '未命名脚本'
        const bundle = currentBundle(name)
        const fileName = `${safeFileName(name)}.loom-script.json`
        const blob = new Blob([`${JSON.stringify(bundle, null, 2)}\n`], { type: 'application/json' })
        const url = URL.createObjectURL(blob)
        try {
          const anchor = doc.createElement('a')
          anchor.href = url
          anchor.download = fileName
          anchor.click()
        } finally {
          setTimeout(() => URL.revokeObjectURL(url), 0)
        }
        setStatus(`已导出 ${fileName}。
脚本文件包含源码、能力和设置 Schema；不会包含 Secret 或已保存的设置值。`)
      }

      async function saveScript() {
        const params = {
          name: nameInput.value,
          runtime: runtimeInput.value,
          source: sourceInput.value,
          settings: parseSettingsSchema(),
          ...(state.entry?.description === undefined ? {} : { description: state.entry.description }),
          ...(state.entry?.suggestedOrder === undefined ? {} : { suggestedOrder: state.entry.suggestedOrder }),
          ...(state.entry ? { recordId: state.entry.recordId, expectedVersion: state.entry.recordVersion } : {}),
        }
        const result = await ctx.rpc.call('js-extension-points.saveScript', params)
        state.entry = result.script
        state.selected = result.script.recordId
        settingsSchemaInput.value = JSON.stringify(result.script.settings ?? [], null, 2)
        await loadSettings(result.script.recordId)
        await reconcileLocalRuntime()
        await loadScripts()
        setStatus(`已保存，但尚未执行。\nruntime: ${result.script.runtime}\n源码哈希 ${result.script.sourceSha256}\n点击“启用并执行”后才会运行。`)
      }

      async function enableScript() {
        if (!state.entry) throw new Error('请先保存或选择一个脚本')
        if (nameInput.value !== state.entry.name || runtimeInput.value !== state.entry.runtime || sourceInput.value !== state.entry.source) {
          throw new Error('当前编辑内容尚未保存；请先保存，再确认执行')
        }
        const capabilities = parseCapabilities()
        const confirmation = [
          `启用并执行脚本：${state.entry.name}`,
          `runtime: ${state.entry.runtime}`,
          `recordVersion: ${state.entry.recordVersion}`,
          `sourceSha256: ${state.entry.sourceSha256}`,
          '',
          '脚本级能力：',
          JSON.stringify(capabilities, null, 2),
          '',
          state.entry.runtime === 'server'
            ? '该脚本会以可信本地 Node.js 代码运行，并可在授权范围内访问宿主能力。继续吗？'
            : '该脚本会以同源浏览器代码运行，可访问当前页面 DOM；它没有独立安全沙箱。继续吗？',
        ].join('\n')
        if (!window.confirm(confirmation)) {
          setStatus('已取消执行。')
          return
        }
        const result = await ctx.rpc.call('js-extension-points.authorizeScript', {
          recordId: state.entry.recordId,
          expectedVersion: state.entry.recordVersion,
          enabled: true,
          capabilities,
        })
        state.entry = result.script
        await reconcileLocalRuntime()
        await loadScripts()
        const runtime = runtimeFor(state.entry.recordId)
        setStatus(`已提交启用。运行状态：${runtime?.state ?? 'unknown'}${runtime?.error ? `\n${runtime.error}` : ''}`, runtime?.state === 'failed')
      }

      async function disableScript() {
        if (!state.entry) throw new Error('请先选择一个脚本')
        if (!window.confirm(`停用脚本：${state.entry.name}？\n当前运行实例会被释放。`)) return
        const result = await ctx.rpc.call('js-extension-points.authorizeScript', {
          recordId: state.entry.recordId,
          expectedVersion: state.entry.recordVersion,
          enabled: false,
          capabilities: state.entry.capabilities,
        })
        state.entry = result.script
        await reconcileLocalRuntime()
        await loadScripts()
        setStatus('脚本已停用。')
      }

      async function deleteScript() {
        if (!state.entry) throw new Error('请先选择一个脚本')
        if (!window.confirm(`永久删除脚本：${state.entry.name}？\nExtension Record 会被删除。`)) return
        await ctx.rpc.call('js-extension-points.deleteScript', {
          recordId: state.entry.recordId,
          expectedVersion: state.entry.recordVersion,
        })
        clearEditor()
        await reconcileLocalRuntime()
        await loadScripts()
        setStatus('脚本已删除。')
      }

      async function reconcileRuntime() {
        const result = await ctx.rpc.call('js-extension-points.reconcileScripts')
        state.runtime = Array.isArray(result?.scripts) ? result.scripts : []
        const local = await reconcileLocalRuntime()
        renderList()
        const statuses = [...state.runtime, ...local.filter(item => !state.runtime.some(server => server.recordId === item.recordId))]
        setStatus(`运行时已重载。\n${statuses.map(item => `${item.recordId}: ${item.state}${item.error ? ` (${item.error})` : ''}`).join('\n') || '没有脚本实例。'}`)
      }

      async function listHooks() {
        const [clientHooks, serverResult] = await Promise.all([
          ctx.hooks.list({ includeHandlers: true }),
          ctx.rpc.call('js-extension-points.listHooks', { includeHandlers: true }),
        ])
        const registry = {
          server: Array.isArray(serverResult?.hooks) ? serverResult.hooks : [],
          client: Array.isArray(clientHooks) ? clientHooks : [],
        }
        hooksOutput.hidden = false
        hooksOutput.textContent = JSON.stringify(registry, null, 2)
        setStatus(`Hook 注册表：Server ${registry.server.length} 个，Client ${registry.client.length} 个。`)
      }

      function clearEditor() {
        state.selected = undefined
        state.entry = undefined
        nameInput.value = ''
        runtimeInput.value = 'server'
        sourceInput.value = ''
        capabilitiesInput.value = JSON.stringify(defaultCapabilities, null, 2)
        settingsSchemaInput.value = '[]'
        state.settings = []
        state.settingsValues = {}
        state.secretStatuses = {}
        renderSettings()
        updateControls()
        settingsStatus.textContent = ''
      }

      newScript()
      void loadInitial()

      return {
        dispose() {
          root.replaceChildren()
        },
      }
    },
  })
  void scriptRuntime.reconcile().catch(error => {
    ctx.logger.error('Client script runtime initialization failed', {
      event: 'script.runtime_initialize_failed',
      data: { message: error instanceof Error ? error.message : String(error) },
    })
  })
  return {
    async dispose() {
      await scriptRuntime.stopAll()
      await registration.dispose()
    },
  }
}
