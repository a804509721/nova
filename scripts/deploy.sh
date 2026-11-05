#!/usr/bin/env bash
# ============================================================
# Nova — Linux/macOS 一键部署（干净机器：装依赖 + 起内核 + 启动）
# 前置：Node.js >= 18 与 Python 3.10+ 已在 PATH
# 用法：bash scripts/deploy.sh           （安装并启动）
#       bash scripts/deploy.sh check     （只验证环境，不启动）
# ============================================================
set -e
cd "$(dirname "$0")/.."

echo "[1/4] 检查环境"
command -v node >/dev/null || { echo "  x 未找到 node，请先安装 Node.js >= 18"; exit 1; }
command -v python3 >/dev/null || { echo "  x 未找到 python3，请先安装 Python 3.10+"; exit 1; }
echo "  node $(node -v)"
echo "  $(python3 -V)"

echo "[2/4] 外壳依赖"
npm install --no-fund --no-audit

echo "[3/4] installing kernel (first run creates venv + pip install -e, then starts)"
npm run kernel:install

if [ "$1" = "check" ]; then
  echo "[4/4] check 模式：不启动。验证清单见 docs/DEPLOY.md"
  exit 0
fi

echo "[4/4] starting Nova"
npm start
