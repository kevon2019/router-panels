#!/bin/sh
# x55-luci.sh — 给 LuCI 用的有界调用包装：AT 口被拨号/其它操作占用时，
# 宁可快速返回错误，也不要把 Web 页面卡死。
#   usage: x55-luci.sh <max_seconds> <cmd> [args...]
MAX=${1:-10}; shift
[ $# -gt 0 ] || { echo '{"error":"no command"}'; exit 0; }
OUT=/tmp/x55-luci.$$.out
LOCK=/var/run/x55-at.lock

i=0
while ! mkdir "$LOCK" 2>/dev/null; do
	i=$((i+1))
	if [ $i -gt 15 ]; then
		echo '{"error":"AT 忙：模组正在拨号或被其它操作占用，请稍后重试"}'
		exit 0
	fi
	sleep 1
done

"$@" >"$OUT" 2>&1 &
P=$!
i=0
while kill -0 "$P" 2>/dev/null; do
	i=$((i+1))
	if [ $i -gt "$MAX" ]; then
		kill -9 "$P" 2>/dev/null
		echo '{"error":"AT 无响应（超时 '"$MAX"'s）：模组可能未插 SIM、未联网或被拨号占用"}'
		break
	fi
	sleep 1
done
wait "$P" 2>/dev/null
cat "$OUT" 2>/dev/null
rm -f "$OUT"
rmdir "$LOCK" 2>/dev/null
exit 0
