# JS Extension Points

Loom Studio 宿主级 Hook API 的首个运行时消费者。

当前状态：Server-only 垂直切片。

- 脚本源码保存为 Extension Record，类型为 `js-extension-points.script@1`；
- 保存源码不会采用新版本；`authorizeScript` 显式启用并采用当前 `sourceSha256`；
- Server 脚本通过 `activate(api)` 注册 observe Hook Handler，或定义 `js-extension-points.user.*` 动态 Hook Contract；
- 脚本级能力由 Record 中的 `capabilities` 控制；
- 脚本可访问 Record、Config、State、History 的受权子集；
- Client 脚本管理面板已接入，可在扩展工作台创建、编辑、保存、启用和停用 Server 脚本；
- Client / Client Worker 用户脚本执行运行时尚未接入。

宿主 API 方案见仓库根目录：

- `docs/workbench/plans/host-extension-point-api-plan.md`
- `docs/workbench/plans/host-extension-point-api-types.md`

## RPC

- `js-extension-points.listScripts`
- `js-extension-points.getScript`
- `js-extension-points.saveScript`
- `js-extension-points.authorizeScript`
- `js-extension-points.deleteScript`
- `js-extension-points.listRuntime`
- `js-extension-points.reconcileScripts`

## 使用

1. 安装并启用 `js-extension-points` 的 Server 与 Client 模块；
2. 在扩展授权面板授予 Server 模块所需的 `hooks.handle`、`hooks.define`、`hooks.invoke`；
3. 打开扩展工作台的 “JS Extension Points” 面板；
4. 新建脚本、保存源码，再点击“启用并执行”并确认源码哈希与能力；
5. Agent Tool 可列出、保存和授权脚本；保存不执行，授权执行必须经过宿主针对每次调用的工具审批，不提供持久免审。

## Agent Tools

- `js-extension-points/list_scripts`：只读列出脚本摘要与运行状态；
- `js-extension-points/save_script`：保存 Record，不执行；需要本次调用审批；
- `js-extension-points/authorize_script`：启用/停用；启用前展示 runtime、revision、Record 和脚本级能力，由宿主等待用户本次调用审批。

## 验证

```bash
node --check server.js
node --test test/*.test.js
```

> 同进程 JavaScript 不是安全沙箱。只能运行用户显式来源与启用的可信本地脚本。
