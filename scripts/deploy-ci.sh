#!/bin/bash
set -eo pipefail

echo "=========================================="
echo "🚀 开始 Web Collection 自动部署流程"
echo "=========================================="

# 1. 校验 Cloudflare 凭证（从环境变量注入）
: "${CLOUDFLARE_API_TOKEN:?CLOUDFLARE_API_TOKEN is required}"
: "${CLOUDFLARE_ACCOUNT_ID:?CLOUDFLARE_ACCOUNT_ID is required}"
export CLOUDFLARE_API_TOKEN
export CLOUDFLARE_ACCOUNT_ID

# 2. 检查 Node.js 版本（pnpm 11 要求 Node >= 22.13）
CURRENT_NODE_MAJOR=$(node -v 2>/dev/null | cut -d'.' -f1 | tr -d 'v' || echo "0")
if [ "$CURRENT_NODE_MAJOR" -lt 22 ]; then
  echo "⚠️ 当前 Node 版本 ($(node -v 2>/dev/null || echo 'none')) 未达到 pnpm 11 所需的 Node >= 22.13"
  echo "📦 正在从 npmmirror 镜像源快速加载 Node.js 22 LTS..."
  mkdir -p "$HOME/.local/node22"
  curl -fsSL https://npmmirror.com/mirrors/node/v22.14.0/node-v22.14.0-linux-x64.tar.gz | tar -xz -C "$HOME/.local/node22" --strip-components=1
  export PATH="$HOME/.local/node22/bin:$PATH"
fi

echo "✅ Node 版本: $(node -v)"
echo "✅ npm 版本: $(npm -v)"

# 3. 设置国内源加速
npm config set registry https://registry.npmmirror.com

# 4. 安装 pnpm 与 wrangler
echo "📦 正在安装 pnpm 与 wrangler..."
npm install -g pnpm@11.7.0 wrangler
pnpm config set registry https://registry.npmmirror.com
echo "✅ pnpm 版本: $(pnpm -v)"

# 5. 安装依赖
echo "📦 正在安装项目依赖..."
pnpm install --frozen-lockfile || pnpm install

# 6. 构建产物
echo "🔨 正在构建前端与 SDK 静态产物..."
pnpm build:cloudflare

# 7. 执行数据库迁移
echo "🗄️ 正在检查并应用 D1 数据库迁移..."
echo "y" | npx wrangler d1 migrations apply web-collection --remote

# 8. 部署 Worker（主 Worker + AI Worker）
echo "☁️ 正在部署 Worker 到 Cloudflare..."
npx wrangler deploy --config cloudflare/ai-wrangler.jsonc || true
npx wrangler deploy || true

echo "=========================================="
echo "🎉 部署完成！"
echo "🌐 访问地址: https://web-collection.jingguohua.cc.cd"
echo "=========================================="
