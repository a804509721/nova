#!/usr/bin/env bash
# ============================================================
# 装 GitHub MCP（两种模式，默认远端）
#
#   ./scripts/install-github-mcp.sh ghp_xxxxxxxx            # 远端 HTTP（推荐，零安装）
#   ./scripts/install-github-mcp.sh ghp_xxxxxxxx --stdio    # 本地 npx 包（离线可用，但已归档）
#   ./scripts/install-github-mcp.sh --remove                # 卸载
#
# 令牌落 data/.github-token（0600），mcp-extra.json 也改成 0600。
# 装完要重启工作台：curl -s -X POST -H "x-nova-token: $TOK" $NOVA_SHELL_URL/api/shell/restart
# ============================================================
set -eu

DATA_DIR="${NOVA_DATA_DIR:-/home/ubuntu/nova/data}"
EXTRA="$DATA_DIR/mcp-extra.json"
TOKEN_FILE="$DATA_DIR/.github-token"
LAUNCHER="/home/ubuntu/nova/scripts/mcp-github-stdio.sh"
NPX="/home/ubuntu/.nvm/versions/node/v22.23.2/bin/npx"

MODE="remote"
TOKEN=""
for a in "$@"; do
  case "$a" in
    --stdio) MODE="stdio" ;;
    --remove) MODE="remove" ;;
    -*) echo "未知参数: $a"; exit 2 ;;
    *) TOKEN="$a" ;;
  esac
done

if [ "$MODE" = "remove" ]; then
  python3 - "$EXTRA" <<'PY'
import json, sys, os
p = sys.argv[1]
if os.path.exists(p):
    d = json.load(open(p, encoding='utf-8'))
    d = [x for x in d if x.get('name') != 'github']
    json.dump(d, open(p, 'w', encoding='utf-8'), ensure_ascii=False, indent=2)
print('已从 mcp-extra.json 移除 github')
PY
  rm -f "$TOKEN_FILE"
  echo "已卸载。重启后生效。"
  exit 0
fi

if [ -z "$TOKEN" ]; then
  echo "用法: $0 <github-token> [--stdio]"; exit 2
fi

case "$TOKEN" in
  ghp_*|github_pat_*) ;;
  *) echo "⚠️  令牌看起来不像 GitHub PAT（应以 ghp_ 或 github_pat_ 开头），继续执行但请自行确认" ;;
esac

umask 077
printf '%s' "$TOKEN" > "$TOKEN_FILE"
chmod 600 "$TOKEN_FILE"
echo "令牌已写入 $TOKEN_FILE (0600)"

if [ "$MODE" = "stdio" ]; then
  cat > "$LAUNCHER" <<EOF
#!/bin/sh
# 由 install-github-mcp.sh 生成：从 data/.github-token 读令牌，避免写进 JSON
TOKEN=\$(cat "$TOKEN_FILE" 2>/dev/null || true)
if [ -z "\$TOKEN" ]; then echo "缺少 $TOKEN_FILE" >&2; exit 1; fi
GITHUB_PERSONAL_ACCESS_TOKEN="\$TOKEN" exec $NPX -y @modelcontextprotocol/server-github
EOF
  chmod 700 "$LAUNCHER"
  python3 - "$EXTRA" "$LAUNCHER" <<'PY'
import json, sys, os
p, launcher = sys.argv[1], sys.argv[2]
d = json.load(open(p, encoding='utf-8')) if os.path.exists(p) else []
d = [x for x in d if x.get('name') != 'github']
d.append({
    'name': 'github',
    'command': launcher,
    'args': [],
    'desc': 'GitHub（本地 stdio，@modelcontextprotocol/server-github，已归档但可用；令牌在 data/.github-token）',
    'source': 'manual',
})
json.dump(d, open(p, 'w', encoding='utf-8'), ensure_ascii=False, indent=2)
print('已写入 stdio 配置:', launcher)
PY
else
  python3 - "$EXTRA" "$TOKEN" <<'PY'
import json, sys, os
p, token = sys.argv[1], sys.argv[2]
d = json.load(open(p, encoding='utf-8')) if os.path.exists(p) else []
d = [x for x in d if x.get('name') != 'github']
d.append({
    'name': 'github',
    'url': 'https://api.githubcopilot.com/mcp/',
    'headers': {'Authorization': 'Bearer ' + token},
    'desc': 'GitHub 官方远端 MCP（api.githubcopilot.com），零安装；令牌同存 data/.github-token',
    'source': 'manual',
})
json.dump(d, open(p, 'w', encoding='utf-8'), ensure_ascii=False, indent=2)
print('已写入远端配置: https://api.githubcopilot.com/mcp/')
PY
fi

chmod 600 "$EXTRA"
echo "配置已更新: $EXTRA (0600)"
echo
echo "下一步：重启工作台让内核加载它"
echo '  curl -s -X POST -H "x-nova-token: $TOK" $NOVA_SHELL_URL/api/shell/restart'
echo "重启后验证：MCP 页签里应出现 github；工具名形如 mcp_github_*"
