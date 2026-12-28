#!/bin/sh
# =============================================================================
# 开机后自动核验：等编排器 core-done，生成本次开机时序与健康报告。
# 输出：/root/boot-logs/VERIFY.md（每次开机覆盖，历史见 boot-<btime>.log）
# =============================================================================
STATE=/var/run/boot-orchestrator
OUT=/root/boot-logs/VERIFY.md
mkdir -p "$STATE" /root/boot-logs

# 以最新 boot-*.log 为准：NTP 校时后 /proc/stat 的 btime 会偏移，
# 不能再用当前 btime 反推本次开机的日志名。
BOOTLOG=$(ls -t /root/boot-logs/boot-*.log 2>/dev/null | head -1)
if [ -n "$BOOTLOG" ]; then
	BT=$(basename "$BOOTLOG" | sed 's/^boot-//; s/\.log$//')
else
	BT=$(awk '/^btime/{print $2}' /proc/stat 2>/dev/null)
	[ -n "$BT" ] || BT=$(date +%s)
	BOOTLOG="/root/boot-logs/boot-$BT.log"
fi
LOG="$OUT"

# 最多等 20 分钟（WAN 很慢时编排器也会超时继续）
i=0
while [ ! -f "$STATE/core-done" ] && [ "$i" -lt 240 ]; do
	sleep 5
	i=$((i + 1))
done

uptime_s() { cut -d. -f1 /proc/uptime 2>/dev/null; }
svc_state() { ubus call service list "{\"name\":\"$1\"}" 2>/dev/null | grep -q '"running": *true' && echo running || echo stopped; }
port_state() { netstat -tln 2>/dev/null | grep -q ":$1 " && echo LISTEN || echo "-"; }

{
	echo "# 开机时序核验报告"
	echo
	echo "- 生成时间：$(date '+%F %T %Z')"
	echo "- boot_epoch：$BT（$(date -d "@$BT" '+%F %T' 2>/dev/null)）"
	echo "- 当前 uptime：$(uptime_s)s"
	echo "- core-done：$([ -f "$STATE/core-done" ] && echo yes || echo NO)"
	echo "- panels-done：$([ -f "$STATE/panels-done" ] && echo yes || echo NO)"
	echo "- defer-done：$([ -f "$STATE/defer-done" ] && echo yes || echo NO)"
	echo "- defer-paused：$([ -f "$STATE/defer-paused" ] && echo yes || echo NO)"
	echo "- DSH URL：$(cat /var/run/dsh-web.url 2>/dev/null || echo '(未生成)')"
	echo
	echo "## 一、编排器阶段日志（含 +秒）"
	echo '```'
	if [ -f "$BOOTLOG" ]; then
		grep -E '阶段|\[OK\]|\[FAIL\]|\[start\]|\[WARN\]|\[guard\]|\[defer\]|\[retry\]|编排完成' "$BOOTLOG" | head -120
	else
		echo "缺少 $BOOTLOG"
	fi
	echo '```'
	echo
	echo "## 二、关键服务状态"
	echo '| 服务 | 状态 |'
	echo '|---|---|'
	for s in mwan3 cloudflared dsh-web openbox openbox-panel redirect-firewall-guard cron boot-watchdog uhttpd; do
		echo "| $s | $(svc_state "$s") |"
	done
	echo
	echo "## 三、端口"
	echo '| 端口 | 用途 | 状态 |'
	echo '|---|---|---|'
	for p in 22 53 80 3210 7892 7891 7853 3036; do
		case "$p" in
		22) d="SSH" ;;
		53) d="dnsmasq" ;;
		80) d="LuCI/uhttpd" ;;
		3210) d="DSH 面板" ;;
		7892) d="OpenBox redirect（仅 redirect 模式）" ;;
		7891) d="OpenBox mixed" ;;
		7853) d="OpenBox DNS" ;;
		3036) d="OpenBox 面板" ;;
		esac
		echo "| $p | $d | $(port_state "$p") |"
	done
	echo
	echo "## 四、WAN / mwan3"
	echo '```'
	ip -4 -brief addr show pppoe-Wan10010 2>/dev/null
	ip -4 -brief addr show pppoe-Wan10086 2>/dev/null
	ip -4 -brief addr show usb0 2>/dev/null
	echo "--- mwan3 ---"
	mwan3 status 2>/dev/null | head -16
	echo "--- 5G 隔离 ---"
	cat /var/run/5g-quarantine/quarantined 2>/dev/null >/dev/null && echo "quarantined" || echo "not quarantined"
	echo '```'
	echo
	echo "## 五、rc.d 核心数量与剩余自启动"
	echo '```'
	echo "S links: $(ls /etc/rc.d/S* 2>/dev/null | wc -l)"
	for l in /etc/rc.d/S*; do basename "$(readlink "$l" 2>/dev/null)"; done 2>/dev/null | tr '\n' ' '
	echo
	echo '```'
	echo
	echo "## 六、5G / 守护狗日志尾部"
	echo '```'
	tail -15 /root/boot-logs/5g.log 2>/dev/null
	echo "--- watchdog ---"
	tail -15 /root/boot-logs/watchdog.log 2>/dev/null
	echo '```'
	echo
	echo "## 七、阶段 7 尾部与最终状态"
	echo '```'
	tail -35 "$BOOTLOG" 2>/dev/null
	echo
	echo "started markers: $(ls "$STATE"/started-* 2>/dev/null | wc -l)"
	echo "defer-done: $([ -f "$STATE/defer-done" ] && echo yes || echo no)  defer-paused: $([ -f "$STATE/defer-paused" ] && echo yes || echo no)"
	echo "docker: total=$(/usr/bin/docker ps -aq 2>/dev/null | wc -l) running=$(/usr/bin/docker ps -q 2>/dev/null | wc -l)"
	echo '```'
} > "$LOG" 2>&1

logger -t boot-verify "核验报告已生成：$LOG"
