# Release Checklist: `fix-emrank-linuxdo-login`

## 1. 变更范围与仓库状态核对
- **功能分支**：`fix/linuxdo-cf-login`
- **基线 Commit**：`e85d22a230b37c9edab17a47649458c463365da3`（`origin/main`）
- **变更文件清单**：
  - `lib/browser-login.mjs`
  - `lib/emrank-api.mjs`
  - `index.mjs`
  - `test/emrank.test.mjs`
  - `README.md`
  - `docs/dev-records/2026-12-18-fix-emrank-linuxdo-login/{task-card.md,dev-log.md,test-evidence.md,release-checklist.md}`
- **提交链要求**：线性基于 `origin/main`，无无意义 merge commit，工作区干净。

## 2. 合规与安全检查
- [x] 无任何 Cloudflare / Turnstile 绕过、自动点击、stealth 伪装或 UA/指纹欺骗代码。
- [x] 未读取、打印、落盘或提交真实 `__Host-gateway_session`、API Key、LinuxDo 账号密码或本地 `~/.config/magpie/` auth 文件。
- [x] 未修改主 checkout、Codync 主仓、安装态 `node_modules` 或系统全局配置。
- [x] Step 2 阶段未执行 `git push` 或快进本地 `main`。

## 3. 测试与门禁核对
- [x] `node --check` 全部 `.mjs` 文件退出码 `0`。
- [x] `npm test`（`node --test test/emrank.test.mjs`）：14/14 通过（0 失败，0 跳过）。
- [x] `bun test test/emrank.test.mjs`：14/14 通过（对齐 Magpie Bun 宿主运行时）。
- [x] 真实 Chrome 159 本地自签 HTTPS 闭环验证退出码 `0`。
- [ ] 待 Step 3「独立验收官」复核代码 diff、合规红线与测试证据。
- [ ] 待后续流程审批门禁批准后，快进本地 `main` 并推送 `origin`（如需发布新 npm/GitHub tag，建议在发版提交将 `package.json` 版本由 `0.2.2` 升至 `0.2.3`）。

## 4. 回滚方案
- 若上线或本地复验发现异常，可将 `main` 回退至基线 Commit `e85d22a230b37c9edab17a47649458c463365da3`：
  ```bash
  git revert --no-commit <fix-commits> # 或在未对外发布前重置至 e85d22a230b37c9edab17a47649458c463365da3
  ```
