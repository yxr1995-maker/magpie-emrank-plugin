#!/usr/bin/env bash
set -euo pipefail

REPO_NAME="${1:-magpie-emrank-plugin}"
DESC="Magpie & OpenCode provider plugin for EMRank (browser sign-in, embedding/rerank/decision models, token quota & daily check-in)"

cd "$(dirname "$0")"

if [ ! -d .git ]; then
  git init -b main
fi

git add -A
if ! git diff --cached --quiet; then
  git commit -m "feat: EMRank Magpie plugin with browser sign-in and daily check-in"
fi

if command -v gh >/dev/null 2>&1; then
  if ! gh auth status >/dev/null 2>&1; then
    echo "检测到未登录 GitHub CLI，正在启动浏览器授权登录..."
    gh auth login -p https -w
  fi

  GH_USER="$(gh api user -q .login)"
  if gh repo view "${GH_USER}/${REPO_NAME}" >/dev/null 2>&1; then
    git remote remove origin 2>/dev/null || true
    git remote add origin "https://github.com/${GH_USER}/${REPO_NAME}.git"
    git push -u origin main
  else
    gh repo create "${REPO_NAME}" --public --description "${DESC}" --source=. --remote=origin --push
  fi

  gh repo edit "${GH_USER}/${REPO_NAME}" \
    --add-topic magpie-plugin \
    --add-topic opencode-plugin \
    --add-topic emrank >/dev/null 2>&1 || true

  echo ""
  echo "✅ 已成功开源至：https://github.com/${GH_USER}/${REPO_NAME}"
  echo "📦 Magpie 安装命令：magpie plugin add github:${GH_USER}/${REPO_NAME}"
else
  echo "未检测到 GitHub CLI (gh)。你可以："
  echo "  方式 1（推荐，macOS）：运行 'brew install gh && bash publish-github.sh'"
  echo "  方式 2：在 https://github.com/new 创建公开空仓库 ${REPO_NAME}，然后运行："
  echo "          git remote add origin https://github.com/<你的用户名>/${REPO_NAME}.git"
  echo "          git push -u origin main"
fi
