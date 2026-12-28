#!/bin/sh
# queue-poll.sh —— 由 cron 每分钟调用：执行 workspace/patch/queue/ 下的待办脚本
# v2：加僵尸锁自愈 + 全路径日志，避免一次异常后永久停摆
Q=/mnt/data/Trae/patch/queue
OUT=/mnt/data/Trae/patch/out
DONE=/mnt/data/Trae/patch/done
LOG=/mnt/data/ai-panel/log/queue.log
LOCK=/var/run/queue-poll.lock

mkdir -p "$OUT" "$DONE" 2>/dev/null
[ -d "$Q" ] || exit 0

now=$(date +%s)

# 僵尸锁自愈：锁目录存在但超过 5 分钟，说明上次异常退出，强制清掉
if [ -d "$LOCK" ]; then
  lm=$(date -r "$LOCK" +%s 2>/dev/null)
  case "$lm" in ''|*[!0-9]*) lm=$now ;; esac
  age=$((now - lm))
  if [ "$age" -gt 300 ]; then
    rmdir "$LOCK" 2>/dev/null
    echo "$(date '+%F %T') CLEAN stale lock age=${age}s" >> "$LOG"
  else
    exit 0
  fi
fi

mkdir "$LOCK" 2>/dev/null || exit 0
trap 'rmdir "$LOCK" 2>/dev/null' EXIT INT TERM

f=$(ls -1 "$Q"/*.sh 2>/dev/null | head -1)
[ -n "$f" ] || exit 0
name=$(basename "$f")

if ! grep -q 'QUEUE-RUN-OK' "$f" 2>/dev/null; then
  echo "$(date '+%F %T') SKIP $name (缺 QUEUE-RUN-OK)" >> "$LOG"
  mv "$f" "$DONE/$name.nomarker" 2>/dev/null
  exit 0
fi

echo "$(date '+%F %T') RUN  $name" >> "$LOG"
if command -v timeout >/dev/null 2>&1; then
  timeout 300 sh "$f" > "$OUT/$name.log" 2>&1
else
  sh "$f" > "$OUT/$name.log" 2>&1
fi
rc=$?
echo "--- exit=$rc at $(date '+%F %T') ---" >> "$OUT/$name.log"
echo "$(date '+%F %T') DONE $name rc=$rc" >> "$LOG"
mv "$f" "$DONE/$name.ran" 2>/dev/null
exit 0
