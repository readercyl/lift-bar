# LiftBar（浮力条）

输入框底栏常驻「额度与 Token 用量胶囊」+ 每轮回复底部「本轮用量」徽章。零第三方依赖，不改 `Antigravity.app` 本体，独立于 Cockpit Tools。

> 当前仅支持 **Antigravity 桌面版**；后台以轻量 `launchd` 守护进程待机（约 0.0% CPU），打开反重力即自动挂载。未来如需适配 Codex 等其他桌面端，可按客户端拆出独立挂载适配器。

## 功能

1. **底栏左胶囊（额度与性能）**：常驻输入框底栏中间，展示 `5h` 剩余额度、`周` 剩余额度、上下文占用圆环、输出速度（TPS）。
   - 悬停预览 / 点击固定弹窗：`5h`、`周`（含重置倒计时）、`首 token 平均 (TTFT)`、`输出速度 (TPS)`、`上下文已用` 分段彩色进度条（系统提示词 / 工具定义 / 对话消息）、`会话统计`（轮数 / 步数、模型用时、工具调用用时）。
2. **底栏右胶囊（Token 总用量）**：展示当前会话累计总 Token 与 `命中 XX%`（按会话 LRU 缓存，切回已访问对话零闪烁直出并后台静默刷新）。
   - 悬停预览 / 点击固定弹窗：`总用量`、`命中`、`未缓存输入`、`缓存读取`（有写入时加 `缓存写入`）、`输出`。
3. **每轮底部「本轮用量」徽章**：贴在每条回复底部的操作栏右侧（`用量 195K tok`），自动把后台任务唤醒归并回所属用户轮次。
   - 悬停预览 / 点击固定弹窗：`本轮总用量`、`模型`、`缓存命中`、`未缓存输入`、`缓存读取`（有写入时加 `缓存写入`）、`输出`。
4. **窄窗口自适应**：空间不足时依次收起 `命中 XX%` → 右胶囊（明细并入左胶囊弹窗）→ TPS → 上下文圆环，不遮挡原生按钮。

## 口径说明

- `总用量 = 未缓存输入 + 缓存读取 + 缓存写入 + 输出`
- `缓存命中 / 命中 = 缓存读取 / (未缓存输入 + 缓存读取 + 缓存写入)`
- `首 token 平均 (TTFT)` = 已完成请求的 `timeToFirstToken` 算术平均
- `输出速度 (TPS)` = 已完成请求 `sum(outputTokens) / sum(streamingDuration)`（过滤 `< 0.05s`）
- `模型用时` = 已完成请求的 `timeToFirstToken + streamingDuration` 累加；`工具调用用时` = `CORTEX_STEP_TYPE_GENERIC` 执行区间合并（并行工具不重复计时间）
- 按 `responseId` / `messageId` 去重，有 `retryInfos` 时取最后一次重试的真实用量。
- 查看图片时（弹出灯箱给底层加 `aria-hidden`），胶囊继续常驻在底层遮罩之下，不遮挡图片缩放按钮也不消失。

## 使用

```bash
# 运行单元测试
npm test

# 安装开机自启后台守护进程（launchd，随打开反重力自动挂载，并默认每 6 小时自动跟进仓库更新）
/bin/bash install.sh

# 查看状态 / 立即检查更新 / 仅注入一次 / 移除注入
npm run status
npm run update
npm run once
npm run remove

# 卸载守护进程并清理页面注入
/bin/bash uninstall.sh
```

> 说明：
> - **自动升级**：通过 `git clone` 安装的用户，守护进程会在工作区干净且位于 `main` 分支时自动 `fetch` 并 `--ff-only` 拉取公开仓库更新（前端文件热更新秒生效；`daemon.mjs` 变更时自动交由 `launchd` 无感重启）。如需关闭自动升级，设置环境变量 `LIFTBAR_AUTO_UPDATE=0`；手动改动过本地文件或 ZIP 下载的副本会安全跳过，绝不覆盖本地修改。
> - **启动器与冷启动**：`install.sh` 会同时在 `/Applications/Antigravity-LiftBar.app` 生成换好反重力原版图标的启动器（不修改原版 `Antigravity.app` 签名），把程序坞里的旧图标换成它即可每次自动带 `--remote-debugging-port=0` 启动（若遇反重力自动更新后无端口重启，再点启动器也会提示一键重启并启用）。不需要启动器可设 `LIFTBAR_SKIP_LAUNCHER=1`；也可随时直接运行 `/bin/bash bin/launch-antigravity.sh`。
