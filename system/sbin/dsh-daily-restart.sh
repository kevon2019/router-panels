#!/bin/sh
# 每天 04:00 重启一次 DSH 面板，避免 node/V8 长时间运行后内存膨胀。
RESTART_HOUR=4
num() { v=$(date +"$1" | sed "s/^0//"); [ -z "$v" ] && v=0; echo "$v"; }
while :; do
	h=$(num %H); m=$(num %M); s=$(num %S)
	cur=$((h * 3600 + m * 60 + s))
	target=$((RESTART_HOUR * 3600))
	wait_s=$((target - cur))
	[ "$wait_s" -le 60 ] && wait_s=$((wait_s + 86400))
	logger -t dsh-daily-restart "sleep ${wait_s}s until next restart" 2>/dev/null
	sleep "$wait_s"
	if ( flock -n 9 ) 9>/var/run/dsh-upgrade.lock; then
		logger -t dsh-daily-restart "daily restart of dsh-web" 2>/dev/null
		/etc/init.d/dsh-web restart >/dev/null 2>&1
	else
		logger -t dsh-daily-restart "dsh auto-update in progress; skip daily restart" 2>/dev/null
	fi
	sleep 120
done
