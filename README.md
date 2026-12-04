# JS Extension Points

Loom Studio 宿主级 Hook API 的首个运行时消费者。

当前状态：Server + Client + Client Worker 垂直切片。

- 脚本源码保存为 Extension Record，类型为 `js-extension-points.script.v1`；
- 保存源码不会采用新版本；`authorizeScript` 显式启用并采用当前 `sourceSha256`；
- Server 脚本通过 `activate(api)` 注册 observe/transform/guard/action Hook Handler，或定义 `js-extension-points.user.*` 动态 Hook Contract；
- 脚本级能力由 Record 中的 `capabilities` 控制；
- 脚本可访问 Record、Config、State、History 的受权子集；
- Client 脚本管理面板已接入，可创建、编辑、保存、启用和停用 Server / Client 脚本；
- Client 用户脚本通过同源 ESM 加载，可使用 Hook、Record 读取、Config、State 订阅、History 和 DOM 容器 API；
- Client Worker 用户脚本通过独立 Web Worker 运行，可通过 MessagePort 代理注册 Hook、读写受权 Config 和只读 Record/State/History；DOM 与 State 写入不可用；
- Server 脚本支持类型化设置、只写 Secret、Narrative Postprocessor 注册和宿主手动/自动改写入口。

宿主 API 方案见仓库根目录：

- `docs/workbench/plans/host-extension-point-api-plan.md`
- `docs/workbench/plans/host-extension-point-api-types.md`

## RPC

- `js-extension-points.listScripts`
- `js-extension-points.getScript`
- `js-extension-points.listActiveScripts`
- `js-extension-points.listHooks`
- `js-extension-points.getScriptSettings`
- `js-extension-points.saveScriptSettings`
- `js-extension-points.setScriptSecret`
- `js-extension-points.removeScriptSecret`
- `js-extension-points.importScript`
- `js-extension-points.saveScript`
- `js-extension-points.authorizeScript`
- `js-extension-points.deleteScript`
- `js-extension-points.listRuntime`
- `js-extension-points.reconcileScripts`

## 使用

1. 安装并启用 `js-extension-points` 的 Server 与 Client 模块；
2. 在扩展授权面板授予 Server 和 Client 模块所需的 `hooks.handle`、`hooks.define`、`hooks.invoke`；
3. 打开扩展工作台的 “JS Extension Points” 面板；
4. 新建脚本，或通过“导入文件”载入 `.loom-script.json`，保存源码后再点击“启用并执行”并确认源码哈希与能力；
5. 点击“查看 Hook 注册表”检查当前可见的 Server / Client Hook Contract 与 Handler；
6. Agent Tool 可列出、保存和授权脚本；保存不执行，授权执行必须经过宿主针对每次调用的工具审批，不提供持久免审。

## Agent Tools

- `js-extension-points/list_scripts`：只读列出脚本摘要与运行状态；
- `js-extension-points/save_script`：保存 Record，不执行；需要本次调用审批；
- `js-extension-points/authorize_script`：启用/停用；启用前展示 runtime、revision、Record 和脚本级能力，由宿主等待用户本次调用审批。

## Hook 模式

- `observe`：Handler 返回 `undefined`，不阻塞或改变主流程；
- `transform`：Handler 串行接收上一个输出，结果必须通过 `resultSchema`；
- `guard`：Handler 返回 `{ decision: 'allow' }` 或 `{ decision: 'deny', reason? }`；
- `action`：每个 target/runtime 只允许一个 active Handler，返回 JSON 结果。

Server、Client、Client Worker 使用相同的模式语义。Host 内置生命周期 Hook 目前仍以 observe 为主。

## 已接入 Host Hook 调用点

Server：

- `loom.rpc.beforeDispatch`：guard，拒绝时 RPC Handler 不执行；
- `loom.rpc.invoked` / `loom.rpc.completed`：observe；
- `loom.document.beforeWrite`：guard，拒绝时不启动 Document 写入事务；
- `loom.extension.activated` / `loom.extension.disposed`：observe。

Client：

- `loom.client.command.beforeExecute`：guard；
- `loom.client.command.invoked` / `loom.client.command.completed`：observe；
- `loom.client.notification.transform`：transform，通知显示前转换；
- `loom.client.renderer.mounted` / `loom.client.renderer.disposed`：observe；
- `loom.client.extensionActivated` / `loom.client.extensionDisposed`：observe。

## 脚本文件导入/导出

工作台顶部提供通用的“导入文件”和“导出文件”，不再内置任何硬编码模板按钮。

导出文件格式为 `.loom-script.json`：

```json
{
  "format": "loom-js-extension-script",
  "formatVersion": 1,
  "exportedAt": "2026-12-05T00:00:00.000Z",
  "script": {
    "name": "脚本名",
    "description": "可选",
    "runtime": "server",
    "source": "export async function activate(api) { ... }",
    "capabilities": {},
    "settings": []
  }
}
```

导出内容包含：

- 当前编辑器中的源码；
- runtime；
- 脚本级能力；
- 设置 Schema；
- name / description / suggestedOrder。

不会导出：

- Secret 明文；
- 已保存的 Secret 状态；
- 非 Secret 设置值；
- Record ID、运行状态或源码哈希。

导入时会由 Server 重新校验源码、能力与设置 Schema，并创建一个**未启用**的新 Script Record。导入不会执行代码，也不会自动信任能力；必须再次确认源码哈希和 capability grants 后才能启用。

## 脚本设置与 Secret

Script Record 支持声明类型化设置：

- `text`
- `number`
- `boolean`
- `secret`

非 Secret 值保存在插件 Config；Secret 值写入宿主 SecretStore，插件 UI 只显示“已配置/未配置”，不回显明文。

Server 脚本 API：

```js
const settings = await api.settings.get()
const value = await api.credentials.use('apiKey', async secret => {
  return await callRemote(secret)
})
```

Secret 使用必须同时满足：

- Script Record 声明该 Secret 设置；
- 脚本级 `capabilities.credentials.use` 允许该 key；
- js-extension-points Server 模块具有宿主 `credentials.use` / `credentials.manage` capability。

## Narrative Postprocessor

Server 脚本可以注册宿主 Narrative Postprocessor：

```js
await api.narrative.registerPostprocessor({
  id: 'rewrite',
  label: '修改正文',
  description: '改写当前叙事正文',
  orderIndex: 100,
  async process(input) {
    return { text: rewritten, diagnostics: [] }
  },
})
```

脚本停止或刷新时，插件会自动释放 Postprocessor。宿主 Narrative UI 会使用注册时的 label/description 展示手动操作，并把自动/手动模式、target、signal 和 progress 回调传入脚本。

## Revnovel 迁移文件

Revnovel 迁移脚本已改为普通脚本文件，不再由工作台硬编码导入：

`examples/revnovel-narrative-rewriter.loom-script.json`

通过工作台“导入文件”选择该文件即可创建一个**未启用**的 Server 脚本，包含：

- 原 Revnovel 分段、SSE 解析和合并逻辑；
- Base URL、Model、AutoApply、Timeout、MaxChars 设置；
- `apiKey` Secret 设置；
- Narrative Postprocessor 注册；
- 自动模式关闭时不调用外部服务。

导入后需要填写 API Key、确认设置，并点击“启用并执行”后才会运行。

## Client 脚本

Client 脚本可调用：

- `api.hooks.*`；
- `api.records.list/get`；
- `api.configs.list/get/upsert/subscribe`；
- `api.state.get/subscribe`；
- `api.history.project/extract`；
- `api.ui.createContainer()` 获取插件命名的 DOM 容器；
- `api.logger` 与 `api.signal`。

Client 与 Server 脚本都使用同一源码哈希、Record revision、脚本级 grant 和动态 Hook 命名规则。Client 脚本不是安全沙箱，与宿主同源运行。

Client Worker 脚本还可以调用 `api.hooks.*`、`api.configs.*`、`api.records.list/get`、`api.state.get`、`api.history.project/extract` 和 `api.logger`。Worker 与 UI 通过消息桥隔离，不提供 DOM 或 State 写入。

## 验证

```bash
node --check server.js
node --test test/*.test.js
```

> 同进程 JavaScript 不是安全沙箱。只能运行用户显式来源与启用的可信本地脚本。
