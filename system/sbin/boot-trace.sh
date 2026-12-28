#!/bin/sh
# 一次性开机时序采样：记录 20 分钟内每 5 秒的用户态进程，用于定位启动阻塞。
# 由 /etc/init.d/boot-trace 在 S00 启动；核对完成后可 disable。
OUT=/root/boot-logs
mkdir -p "$OUT"
BT=$(awk '/^btime/{print $2}' /proc/stat 2>/dev/null)
if [ -z "$BT" ] || [ "$BT" = "0" ]; then
	BT=$(date +%s 2>/dev/null)
fi
if [ -z "$BT" ] || [ "$BT" = "0" ]; then
	BT=$(cut -d. -f1 /proc/uptime 2>/dev/null)
fi
[ -n "$BT" ] || BT=unknown
F="$OUT/trace-$BT.log"
{
	echo "=== trace start $(date '+%F %T') btime=$BT ==="
	echo "cmdline: $(cat /proc/cmdline 2>/dev/null)"
	echo "--- dmesg initial ---"
	dmesg 2>/dev/null | tail -60
} > "$F" 2>&1

i=0
while [ "$i" -lt 240 ]; do
	{
		printf -- '--- up=%ss %s load=%s memfree=%sMB procs=%s\n' \
			"$(cut -d. -f1 /proc/uptime)" "$(date +%T)" \
			"$(cut -d' ' -f1-3 /proc/loadavg)" \
			"$(awk '/^MemAvailable:/{print int($2/1024)}' /proc/meminfo 2>/dev/null)" \
			"$(ls /proc 2>/dev/null | grep -c '^[0-9]')"
		ps w 2>/dev/null | grep -vE '\[[^]]*\]$' | grep -vE 'boot-trace|ps w|grep -vE' | tail -18
	} >> "$F"
	sleep 5
	i=$((i + 1))
done
echo "=== trace end $(date '+%F %T') ===" >> "$F"
