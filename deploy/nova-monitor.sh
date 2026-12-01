#!/bin/bash
# Nova 事件监控（G5-M2）— cron: */5 * * * *
# 异常 → POST /api/notifications 进通知中心；同一异常 episode 只报一次，恢复时也报。
# 晨报：每天 08:00 后的首个周期发一条系统状态汇总。
export PATH=/usr/bin:/bin
set -a
. /home/ubuntu/nova.env
set +a
API=http://127.0.0.1:${NOVA_PORT:-53988}
ST=/home/ubuntu/nova/data/monitor-state
LOG=/home/ubuntu/nova/data/monitor.log
mkdir -p "$ST"
now=$(date +%FT%T)

notify() {
  curl -s -m 8 -X POST "$API/api/notifications" \
    -H "x-nova-token: $NOVA_TOKEN" \
    -H "Content-Type: application/json" \
    -d "{\"type\":\"monitor\",\"title\":\"$1\",\"body\":\"$2\"}" >/dev/null 2>&1
  echo "$now $1 — $2" >> "$LOG"
}

edge() { # $1=key $2=1异常/0恢复 $3=标题 $4=正文
  if [ "$2" = 1 ]; then
    [ -f "$ST/$1" ] && return
    echo 1 > "$ST/$1"
    notify "$3" "$4"
  else
    [ -f "$ST/$1" ] || return
    rm -f "$ST/$1"
    notify "$3" "$4"
  fi
}

# 1) nova 服务进程
if systemctl is-active --quiet nova; then
  edge nova 0 恢复 服务进程已恢复运行
else
  edge nova 1 异常 服务进程未运行 systemd 会自动拉起；若连续失败请查 journalctl -u nova
fi

# 2) 端口响应（hang 探测，与看门狗互补：这里只上报，重启交给 nova-watchdog）
if curl -s -o /dev/null -m 5 "http://127.0.0.1:${NOVA_PORT:-53988}/"; then
  edge port 0 恢复 端口恢复响应
else
  edge port 1 异常 端口无响应 进程可能 hang；看门狗会连续两次后重启
fi

# 3) 磁盘
use=$(df --output=pcent / | tail -1 | tr -dc 0-9)
if [ "$use" -ge 85 ]; then
  edge disk 1 异常 根分区使用率 ${use}% 建议清理
else
  edge disk 0 恢复 根分区使用率 ${use}%
fi

# 4) 内存
avail=$(free -m | awk 'NR==2{print $7}')
if [ "$avail" -lt 400 ]; then
  edge mem 1 异常 可用内存仅 ${avail}MB 注意 Nova 之外还有多个常驻服务
else
  edge mem 0 恢复 可用内存 ${avail}MB
fi

# 5) 晨报（每天 08 点后首个周期）
today=$(date +%F)
if [ "$(date +%H)" = 08 ] && [ ! -f "$ST/morning-$today" ]; then
  touch "$ST/morning-$today"
  up=$(uptime -p 2>/dev/null || echo unknown)
  notify "早报" "服务 $up；磁盘 ${use}%；可用内存 ${avail}MB；nova $(systemctl is-active nova)"
fi
