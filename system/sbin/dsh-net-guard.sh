#!/bin/sh
# =============================================================================
# DSH 网络守护狗（限次版）
#   - WiFi：持续恢复；
#   - Wan10010/Wan10086：每次掉线 episode 最多 5 次 ifup/600 秒，
#     5 次或 10 分钟用完即 gaveup，不再尝试，避免拖垮启动/系统；
#   - Wan5G：启动队列完成后单独启动 wan5g-boot-guard，最多 5 次/10 分钟；
#     缺少 SIM 时同样只试 5 次，然后解绑并停止；
#   - mwan3：持续看护。
# =============================================================================
LOG=/root/boot-logs/net-guard.log
mkdir -p /root/boot-logs
if [ -f "$LOG" ] && [ "$(wc -c < "$LOG" 2>/dev/null || echo 0)" -gt 1048576 ]; then
	tail -c 524288 "$LOG" > "$LOG.tmp" 2>/dev/null && mv "$LOG.tmp" "$LOG"
fi
exec 8>/var/run/net-guard.lock
flock -n 8 || exit 0
exec >>"$LOG" 2>&1

log() { printf '[%s +%ss] %s\n' "$(date '+%F %T')" "$(cut -d. -f1 /proc/uptime 2>/dev/null)" "$*"; }
wifi_ok() { pgrep -f hostapd >/dev/null 2>&1 && [ "$(iw dev 2>/dev/null | grep -c 'ssid')" -ge 1 ]; }
wan_ip() { ip -4 -o addr show "pppoe-$1" 2>/dev/null | grep -q 'inet '; }
svc_running() { ubus call service list "{\"name\":\"$1\"}" 2>/dev/null | grep -q '"running": *true'; }

# 等编排器把核心链路（WiFi/WAN/负载均衡）带起来后再开始干预，
# 避免在开机 PPPoE 拨号期间抢先 ifup 打断拨号。
STATE=/var/run/boot-orchestrator
i=0
while [ ! -f "$STATE/core-ready" ] && [ "$i" -lt 240 ]; do
	sleep 5 8>&-
	i=$((i + 5))
done
log "网络守护狗启动（core-ready=$([ -f "$STATE/core-ready" ] && echo yes || echo no)）"
wf=0
f10=0
f86=0
w5g=0
while :; do
	sleep 15 8>&-

	if wifi_ok; then
		wf=0
	else
		wf=$((wf + 1))
		if [ "$wf" -ge 2 ]; then
			log "WiFi 掉线（连续 ${wf} 次），执行 wifi up 恢复"
			log "现场 dmesg: $(dmesg 2>/dev/null | tail -3 | tr '\n' ' ')"
			log "最近的 DSH 危险操作: $(tail -3 /root/boot-logs/dangerous-ops.log 2>/dev/null | tr '\n' ' ')"
			/usr/sbin/wifi-op.sh 180 nonblock /sbin/wifi up >/dev/null 2>&1 8>&-
			[ "$?" = "75" ] && log "已有 WiFi 维护操作在进行，跳过本轮恢复"
			sleep 5 8>&-
			log "恢复结果：SSID=$(iw dev 2>/dev/null | grep -c 'ssid') hostapd=$(pgrep -f hostapd >/dev/null && echo yes || echo no)"
			wf=0
		fi
	fi

	if wan_ip Wan10010; then
		/usr/sbin/wan-retry.sh reset Wan10010 >/dev/null 2>&1 8>&-
		f10=0
	else
		f10=$((f10 + 1))
		if [ "$f10" -ge 2 ]; then
			if /usr/sbin/wan-retry.sh attempt Wan10010 >/dev/null 2>&1 8>&-; then
				log "Wan10010 掉线，交限次重拨处理（最多 5 次/10 分钟）"
			fi
			f10=0
		fi
	fi
	if wan_ip Wan10086; then
		/usr/sbin/wan-retry.sh reset Wan10086 >/dev/null 2>&1 8>&-
		f86=0
	else
		f86=$((f86 + 1))
		if [ "$f86" -ge 2 ]; then
			if /usr/sbin/wan-retry.sh attempt Wan10086 >/dev/null 2>&1 8>&-; then
				log "Wan10086 掉线，交限次重拨处理（最多 5 次/10 分钟）"
			fi
			f86=0
		fi
	fi

	if ip -4 -o addr show usb0 2>/dev/null | grep -q 'inet '; then
		w5g=1
		rm -f /var/run/wan5g-recover.active
	else
		if [ "$w5g" = "1" ] && [ ! -f /var/run/wan5g-recover.active ] && [ ! -f /var/run/wan5g-boot.disabled ]; then
			touch /var/run/wan5g-recover.active
			rm -f /var/run/wan5g-boot.gaveup
			log "Wan5G 掉线（此前在线），启动限次恢复（最多 5 次/10 分钟）"
			/usr/sbin/wan5g-boot-guard.sh >/dev/null 2>&1 8>&- &
		fi
	fi

	# Wan5G 在启动队列（含 defer 软件包）完成后才尝试，避免 USB 重枚举
	# 拖慢启动；defer 队列若长时间未完成，20 分钟后也放行。
	if [ ! -f /var/run/wan5g-boot.started ] && [ ! -f /var/run/wan5g-boot.disabled ]; then
		if [ -f "$STATE/all-done" ] || { [ -f "$STATE/panels-done" ] && [ "$(cut -d. -f1 /proc/uptime 2>/dev/null || echo 0)" -ge 1200 ]; }; then
			touch /var/run/wan5g-boot.started
			log "启动 Wan5G 开机拨号守护（最多 5 次/10 分钟，失败即停止）"
			/usr/sbin/wan5g-boot-guard.sh >/dev/null 2>&1 8>&- &
		fi
	fi

	if ! svc_running mwan3; then
		log "mwan3 未运行，启动"
		timeout 30 /etc/init.d/mwan3 start >/dev/null 2>&1 8>&-
	fi
done
