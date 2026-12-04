# JS Extension Points

Loom Studio 宿主级 Hook API 的首个运行时消费者。

当前状态：Server-only 垂直切片。

- 脚本源码保存为 Extension Record，类型为 `js-extension-points.script@1`；
- 保存源码不会采用新版本；`authorizeScript` 显式启用并采用当前 `sourceSha256`；
- Server 脚本通过 `activate(api)` 注册 observe Hook Handler，或定义 `js-extension-points.user.*` 动态 Hook Contract；
- 脚本级能力由 Record 中的 `capabilities` 控制；
- 脚本可访问 Record、Config、State、History 的受权子集；
- Client / Client Worker 脚本运行时和编辑器 UI 尚未接入。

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

## 验证

```bash
node --check server.js
node --test test/*.test.js
```

> 同进程 JavaScript 不是安全沙箱。只能运行用户显式来源与启用的可信本地脚本。
