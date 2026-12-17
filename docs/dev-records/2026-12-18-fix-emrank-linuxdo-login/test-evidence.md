# Test Evidence: `fix-emrank-linuxdo-login`

## 1. 测试环境与基线
- **分支 / 基线**：`fix/linuxdo-cf-login`（线性基于 `origin/main` `e85d22a230b37c9edab17a47649458c463365da3`）
- **运行时版本**：Node `v26.8.1`、Bun `1.4.2`、本地浏览器 `Google Chrome 159.0.8154.107`
- **隔离日志目录**：`/tmp/magpie-emrank-logs-2026-12-18-fix-linuxdo-cf-login/`（仅本地保留，不入库）

## 2. 实际执行命令与结果摘要

| 检查项 | 命令 | 退出码 | 结果摘要 | 日志文件 |
| --- | --- | --- | --- | --- |
| 基线回归（修改前） | `npm test`（`node --test test/emrank.test.mjs`） | `0` | 2 suites / 8 tests 通过（0 失败，0 跳过） | `baseline-test.log` |
| 语法静态校验（最终修改后） | `node --check index.mjs lib/browser-login.mjs lib/emrank-api.mjs test/emrank.test.mjs` | `0` | 4 个 `.mjs` 文件全部通过语法检查 | `final-syntax-check.log` |
| Node 全量单测与集成测试（最终修改后） | `npm test`（`node --test test/emrank.test.mjs`） | `0` | 3 suites / 14 tests 全部通过（0 失败，0 跳过） | `final-npm-test.log` |
| Bun 运行时全量测试（最终修改后） | `bun test test/emrank.test.mjs` | `0` | 14 pass / 0 fail（对齐 Magpie Bun 宿主运行时） | `final-bun-test.log` |
| 真实 Chrome 159 本地 HTTPS 闭环验证 | 自签 TLS 本地 `emrank.tech` 服务 + `startBrowserLogin()`（无调试端口交互启动 → History/Cookies 探测 → `SIGINT` 关闭 → 无头 `Storage.getCookies` 提取 → 单次 `verifySession`） | `0` | 实测提取到 `__Host-gateway_session` 并校验通过 | `real-chrome-local-e2e.log` |
| Chrome `navigator.webdriver` 对照探针 | 本地 `127.0.0.1` 页面比较 `--remote-debugging-port=0` 与无调试参数 | `0` | `{"with-cdp":"true","no-cdp":"false"}` | （内联探针输出，无落盘敏感信息） |

## 3. 新增用例覆盖矩阵（`test/emrank.test.mjs`）
1. **正常登录成功跳转与会话校验**：
   - 验证默认 `buildBrowserArgs()` 不包含 `--remote-debugging-*` 参数；
   - 模拟用户经 `linux.do` 挑战页面（title `请稍候...`）跳转回 `https://emrank.tech/`（title `EMRank`）后，自动 `SIGINT` 关闭交互窗口，再以 `--headless=new --remote-debugging-port=0 --no-startup-window about:blank` 读取 `__Host-gateway_session` 并单次调用 `verifySession` 成功返回；
   - 另通过本地自签 HTTPS + 真实 `Google Chrome 159` 完成端到端闭环验证。
2. **挑战中断 / 用户取消 / 浏览器关闭时的有序退出**：
   - 验证在 `linux.do` 挑战页或未完成登录前触发 `AbortSignal` 时，优雅终止进程、释放 `lockProfile` 锁、清理临时 `ephemeral` 目录并抛出 `"登录已取消"`；
   - 验证用户在未登录状态下关闭浏览器时，干净报错并提示改用「粘贴 Session Cookie」；
   - 验证用户在完成登录后、History 尚未落盘前手动关闭浏览器时，仍可通过 Phase 2 无头读取成功提取 Cookie 并完成登录。
3. **重复回调、过期或失败 Cookie 不触发无限循环**：
   - 验证持久化 profile 中的历史访问记录与过期 Cookie 不会触发误判；
   - 验证过期/无效 Cookie 仅触发 1 次 `verifySession` 后即终止，不进入重试或循环；
   - 验证 `EMRankPlugin` 同一 `authorize()` 会话重复调用 `callback()` 时，第二次直接拒绝并提示勿重复提交，不会重复拉起浏览器；
   - 验证并发锁定同一 profile 时抛出 `profile_busy`，且 Cloudflare HTML 403 响应归类为 `CLOUDFLARE_CHALLENGE` 而非误报会话过期。
4. **`index.mjs` 单导出函数契约**：
   - 验证模块仅导出唯一的插件函数 `EMRankPlugin`（以及测试辅助常量对象 `_internal`）。

## 4. 客观限制与用户本地复验步骤
- **客观限制声明**：本任务在无用户真实 LinuxDo / EMRank 账号凭据且禁止自动化求解/绕过 Cloudflare Turnstile 的约束下执行，**未在真实线上 `linux.do` 站点上完成人工账号登录闭环**；真实线上 Cloudflare 行为验证需由用户在本地桌面环境完成。
- **用户本地复验步骤**：
  1. 在隔离测试或审批合入更新后重载 Magpie EMRank 插件；
  2. 点击「浏览器登录 EMRank（推荐：持久化记住 LinuxDo 登录态、自动取 Key 与签到）」；
  3. 在弹出的普通 Chrome 窗口中点击「使用 LinuxDo 登录」，确认 `linux.do/session/sso_provider` 可正常完成人机验证（不再无限循环「正在验证...」）并跳转回 `emrank.tech`；
  4. 确认窗口自动关闭且 Magpie 成功同步 API Key 与 Token 余额；
  5. 若需验证无痕小号流程，再测试「浏览器登录新小号」。
- **回滚点**：`e85d22a230b37c9edab17a47649458c463365da3`（`origin/main`）。
