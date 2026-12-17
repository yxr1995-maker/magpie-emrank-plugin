# Task Card: `fix-emrank-linuxdo-login`

## 1. 基本信息
- **目标仓库**：`yxr1995-maker/magpie-emrank-plugin`（独立仓库，默认分支 `main`）
- **基线 Commit**：`e85d22a230b37c9edab17a47649458c463365da3`（`feat: EMRank Magpie plugin with browser sign-in and daily check-in`，`package.json` 版本 `0.2.2`）
- **功能分支**：`fix/linuxdo-cf-login`（从 `origin/main` 线性派生）
- **工作流约束**：Node.js ESM 插件仓库，CI（`.github/workflows/test.yml`）在 Node 20 / 22 上运行 `npm test`（`node --test test/emrank.test.mjs`）；不适用 Rust `fmt`/`clippy`。

## 2. 问题描述与目标
- **现象**：使用插件「浏览器登录 EMRank」跳转到 `https://linux.do/session/sso_provider?sig=...` 时，独立 Chrome 窗口持续停留在 Cloudflare「正在验证...」循环，无法完成 LinuxDo SSO 授权。
- **目标**：定位根因并实施合法的客户端浏览器交互与会话管理修复，消除因插件调试参数导致的 Cloudflare 验证循环；完善中断/取消/关闭退出路径与防重复/防循环保护，补充可重现自动化测试与发版记录。

## 3. 涉及范围
- `lib/browser-login.mjs`：修复浏览器启动与会话读取机制
- `index.mjs`：调整 OAuth `authorize`/`callback` 生命周期、单次防重入与交互提示文案
- `lib/emrank-api.mjs`：补充 `getSession` 的 `AbortSignal` 透传与 Cloudflare HTML 响应识别
- `test/emrank.test.mjs`：保留现有 8 个测试并新增核心场景可重现测试
- `README.md`：更新浏览器登录说明与降级引导
- `docs/dev-records/2026-12-18-fix-emrank-linuxdo-login/`：发版记录四件套

## 4. 安全与合规红线
1. **严禁绕过/规避 Cloudflare 或反机器人检测**：仅使用普通浏览器启动方式与合法会话读取/校验流程；禁止隐藏自动化特征（stealth/anti-detect/伪装 UA 或指纹）、自动点击/解 Turnstile、代理规避或伪造 Cookie/Token。
2. **凭据与隐私保护**：禁止读取、打印、提交任何真实 `__Host-gateway_session`、API Key、LinuxDo 账号密码或本地真实配置/auth 文件。
3. **人工挑战边界**：若目标站点在当前网络环境下要求人工完成 Cloudflare 验证，必须保留用户手动交互并在提示中给出降级方案（「粘贴 Session Cookie」或「仅使用 API Key」）。

## 5. 验收标准
1. 线性基于 `origin/main`（`e85d22a230b37c9edab17a47649458c463365da3`）提交，无无意义 merge commit。
2. `node --check` 校验所有修改 `.mjs` 文件退出码 `0`。
3. `npm test`（`node --test test/emrank.test.mjs`）全量通过（0 失败、0 跳过），覆盖：① 正常登录成功跳转与会话校验；② 挑战中断/用户取消/浏览器关闭时的有序退出；③ 重复回调、过期或失败 Cookie 不触发无限循环；④ `index.mjs` 单导出函数契约。
4. 四件套完整且诚实记录本地已测范围与在线复验限制。
