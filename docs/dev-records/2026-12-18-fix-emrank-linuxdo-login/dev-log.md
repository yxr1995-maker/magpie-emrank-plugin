# Dev Log: 修复 EMRank 插件浏览器登录 LinuxDo 循环 Cloudflare 验证

## 1. 根因分析

### 1.1 原实现机制（`e85d22a`）
1. `lib/browser-login.mjs` 的 `buildBrowserArgs()` 在启动交互登录窗口时无条件附加 `--remote-debugging-port=0`。
2. `startBrowserLogin()` 启动浏览器后立即读取 `DevToolsActivePort`，通过 `openCdpSession()` 连接 `/json/list` 的页面 WebSocket，发送 `Network.enable` 并每隔 `1200ms` 轮询 `Network.getAllCookies`。
3. `index.mjs` 的 `makeBrowserOAuthMethod()` 在 `authorize()` 阶段即提前启动浏览器并挂起 `setTimeout` 安全定时器，未对 `callback()` 施加单次防重入保护。

### 1.2 问题成因定位
1. **Chrome 调试标志触发 `navigator.webdriver = true`（主因）**：
   - 本地对 Google Chrome `159.0.8154.107` 的实测表明：在相同 `--user-data-dir` 与本地页面下，附带 `--remote-debugging-port=0` 启动时页面 `navigator.webdriver` 为 `true`，而不附带 `--remote-debugging-*` 参数时为 `false`。
   - `emrank.tech`（页面包含 `/cdn-cgi/challenge-platform/scripts/precursor/main.js`）及 `linux.do` 的 SSO 授权页（`https://linux.do/session/sso_provider?sig=...`）前均部署了 Cloudflare 人机验证 / Turnstile。当交互窗口带着 `--remote-debugging-port=0` 及活跃 CDP 会话进入 `linux.do` 时，Cloudflare 检测到自动化/调试特征并持续重置验证，导致窗口无限停留在「正在验证...」。
2. **持久 Profile 锁清理与并发防护不足**：
   - 原 `startBrowserLogin()` 无条件删除 `SingletonLock` / `SingletonSocket`，若已有同配置窗口在运行，新进程可能直接把 URL 交给旧进程并立即退出，或引发配置目录竞态。
3. **`index.mjs` OAuth 回调与 Cloudflare HTML 响应处理不够严谨**：
   - `authorize()` 阶段先起浏览器可能导致尚未展示 `instructions` 即阻塞；缺少 `callback` 防重复提交保护。
   - 当 `GET /api/auth/session` 或 `/api/account` 遭遇 Cloudflare 403/503 HTML 挑战页时，原 `extractError` 会截取原始 HTML，且 `usage()` / `checkin()` 会把 403 误判为会话过期（`signIn: "expired"`）。

---

## 2. 合法修复方案

严格遵守「不绕过/不伪造 Cloudflare 验证、不使用 stealth/anti-detect 隐匿参数、保留人工人机交互」原则，采用社区已验证的**两阶段普通浏览器交互 + 本地无痕回环读 Cookie** 方案：

### 2.1 `lib/browser-login.mjs`
1. **交互阶段默认 `transport: "none"`**：
   - `buildBrowserArgs()` 默认不传递 `--remote-debugging-port` 与 `--remote-debugging-pipe`，以普通桌面浏览器参数（含 Windows Edge `--edge-skip-compat-layer-relaunch`、Chrome++ `--portable`）启动独立或持久化 `--user-data-dir`，保证 `navigator.webdriver === false`，用户可正常完成 Cloudflare 人机验证与 LinuxDo SSO 授权。
2. **跨平台进程锁与基线时间戳防误判**：
   - 新增 `lockProfile()` 原子目录锁与 `checkAndCleanProfileLocks()`（检查 POSIX `SingletonLock` 软链指向的 PID 是否存活，存活则返回 `profile_busy` 提示，不误删活进程锁）。
   - 启动前通过 `readLaunchBaselineUs()` 记录现有 `History` / `Cookies` 的最大 Chromium 时间戳，计算 `minTimestampUs = Math.max(nowUs - 1_000_000, baselineUs + 1)`，防止持久化 profile 中的历史访问记录或旧 Cookie 在新一轮登录刚打开时就触发误判。
3. **只读副本探测完成信号**：
   - `readProfileDb()` 复制 `History` / `Cookies` 及其 `-wal` / `-shm` / `-journal` 副文件到临时目录后再查询（通过 `bun:sqlite` / `node:sqlite`，兼容 Node 20/22 回退），绝不占用运行中 Chrome 的文件锁。
   - `profileShowsConsole()` 校验最新一次（按 `visit_time` 与序号取末条）`CHAIN_END` 导航落在 `origin` 控制台页面（排除 `/login`、`/api/*`、`/cdn-cgi/*`）且标题不匹配 `CHALLENGE_TITLE_RE`（`请稍候` / `Just a moment` / `正在验证` 等）。
   - `profileHasNewSessionCookie()` 检查是否存在 `minTimestampUs` 之后写入且未过期的 `__Host-gateway_session`。
4. **优雅关闭与 Phase 2 无头回环提取 Cookie**：
   - 探测到登录完成（或用户手动关闭浏览器窗口）后，通过 `stopBrowserProcess()`（POSIX 发 `SIGINT`，Windows 调 `CloseMainWindow()`）等待主进程彻底退出并落盘 Cookie。
   - 随后对同一 `userDataDir` 启动短生命周期的无头进程（`--headless=new --remote-debugging-port=0 --no-startup-window about:blank`，绝不访问 `linux.do` 或 `emrank.tech`），通过 `parseDevToolsInfo()` 读取 `DevToolsActivePort` 的浏览器 WebSocket 路径（兼容 `/json/version` 与 `/json/list`），发送 `Storage.getCookies` 提取 `__Host-gateway_session` 后立即关闭无头进程。
   - 对提取到的 Cookie 仅调用 `verifySession()` **单次校验**；未通过或无 Cookie 时立即以明确提示退出，不进入重试或删 Cookie 循环。

### 2.2 `index.mjs` 与 `lib/emrank-api.mjs`
1. `index.mjs` 将 `runBrowserLogin()` 移入 `callback()` 内执行，加入 `callbackConsumed` 单次防重入守卫与 `callbackSignal` 中断清理；更新交互提示，补充 macOS `Cmd+Q` 与 Cloudflare 阻拦时改用「粘贴 Session Cookie」的降级引导；保持 `EMRankPlugin` 单导出函数契约不变。
2. `lib/emrank-api.mjs` 为 `getSession()` 透传 `options`（支持 `AbortSignal`），在 `extractError()` 与 `consoleRequest()` 中识别 Cloudflare HTML 验证页并抛出 `code: "CLOUDFLARE_CHALLENGE"`，避免 `usage()` / `checkin()` 误将网络出口触发的 Cloudflare 403 标为 `signIn: "expired"`。
3. `README.md` 同步更新浏览器登录原理说明与 Cloudflare 排障引导。
