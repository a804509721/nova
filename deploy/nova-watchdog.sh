#!/bin/bash
# Nova 看门狗 — 每分钟探活，进程活着但无响应（hang）时重启。
# 进程直接退出的场景由 systemd Restart=always 兜底，本脚本只管 hang。
# 安装：ubuntu crontab 加一行
#   * * * * * /bin/bash /home/ubuntu/nova/deploy/nova-watchdog.sh
export PATH=/usr/bin:/bin
LOG=/home/ubuntu/nova/data/watchdog.log
URL=http://127.0.0.1:53988/
STATE=/home/ubuntu/nova/data/watchdog-fails
THRESH=2

mkdir -p /home/ubuntu/nova/data
fails=0
[ -f "$STATE" ] && fails=$(cat "$STATE")

if curl -s -o /dev/null -m 5 "$URL"; then
  if [ "$fails" -ge "$THRESH" ]; then
    echo "$(date +%FT%T) 恢复（此前连续 $fails 次无响应，已重启过）" >> "$LOG"
  fi
  echo 0 > "$STATE"
  exit 0
fi

fails=$((fails + 1))
echo $fails > "$STATE"
echo "$(date +%FT%T) 无响应（连续 $fails/$THRESH）" >> "$LOG"

if [ "$fails" -ge "$THRESH" ]; then
  echo "$(date +%FT%T) 触发 systemctl restart nova" >> "$LOG"
  sudo -n systemctl restart nova >> "$LOG" 2>&1
  echo 0 > "$STATE"
fi
