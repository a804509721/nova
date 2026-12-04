#!/bin/bash
# 长跑看门狗：G3（把 Jarvis 结构学进 kernel）掉线即自动重启
# 装法：crontab 每 20 分钟跑一次。G3 收口或当天重启次数超限即静默退出。
set -u
ROOT=/home/ubuntu/nova
LOG=$ROOT/data/longrun-watch.log
GOAL_FILE=$ROOT/data/longrun-goal.txt
BASE="${NOVA_SHELL_URL:-http://127.0.0.1:53988}"
STATE=$ROOT/data/longrun-watch.state
mkdir -p "$(dirname "$LOG")"
ts() { date '+%Y-%m-%d %H:%M:%S'; }
say() { echo "$(ts) $*" >> "$LOG"; }

# 1) G3 是否已经收口 —— 收口就不再重启
if grep -q '^## G3.*🎉\|^## G3.*✅ 完成\|G3 全部阶段已完成' "$ROOT/docs/goals.md" 2>/dev/null; then
  say "G3 已收口，看门狗退出"; exit 0
fi

# 1b) 熔断停机不认熔断，就会每 20 分钟重启一次直到当日上限——熔断等于没熔断。
# longrun-service 在熔断时写 fused.flag，看门狗看到就停手，等人排查。
FLAG=$(find "$ROOT" -path '*/.nova/longrun/fused.flag' -type f 2>/dev/null | head -1)
if [ -n "$FLAG" ]; then
  say "长跑已熔断停机（$(head -c 200 "$FLAG" 2>/dev/null)），看门狗不再重启"; exit 0
fi

# 2) 令牌：从正在监听的服务进程环境里取（NOVA_TOKEN 优先于 data/.auth-token）
TOK=""
PID=$(ss -lptnH "sport = :${BASE##*:}" 2>/dev/null | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2)
[ -n "${PID:-}" ] && TOK=$(tr '\0' '\n' < "/proc/$PID/environ" 2>/dev/null | sed -n 's/^NOVA_TOKEN=//p')
[ -z "$TOK" ] && [ -f "$ROOT/data/.auth-token" ] && TOK=$(tr -d '[:space:]' < "$ROOT/data/.auth-token")
[ -z "$TOK" ] && { say "取不到令牌，跳过"; exit 1; }

# 3) 已有 running 就不动
LIST=$(curl -s -m 10 -H "x-nova-token: $TOK" "$BASE/api/longrun/list")
if echo "$LIST" | grep -q '"state":"running"'; then exit 0; fi
if [ -z "$LIST" ]; then say "API 无响应，跳过"; exit 1; fi

# 4) 当天重启次数上限（3 次），防跑飞烧钱
TODAY=$(date '+%Y-%m-%d')
CNT=$(grep -c "^$TODAY .*重启长跑" "$LOG" 2>/dev/null || echo 0)
if [ "$CNT" -ge 3 ]; then say "今日已重启 $CNT 次，达上限，不再重启"; exit 0; fi

# 5) 重启
[ -f "$GOAL_FILE" ] || { say "缺 goal 文件 $GOAL_FILE"; exit 1; }
BODY=$(python3 - "$GOAL_FILE" <<'PY'
import json, sys
goal = open(sys.argv[1], encoding='utf-8').read()
print(json.dumps({"convId": "c91fced16ff4", "model": "nova-kernel",
                  "maxRounds": 20, "maxMinutes": 480, "push": False, "goal": goal},
                 ensure_ascii=False))
PY
)
RES=$(curl -s -m 20 -X POST "$BASE/api/longrun/start" -H "x-nova-token: $TOK" \
      -H 'Content-Type: application/json' --data-binary "$BODY")
say "重启长跑（今日第 $((CNT+1)) 次）：$RES"
