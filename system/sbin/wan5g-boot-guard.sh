#!/bin/sh
# =============================================================================
# Wan5G 开机拨号守护（每次开机/重启只跑一次）
#   - 等启动队列完成后由 dsh-net-guard 启动，避免 5G USB 重枚举拖慢 USB SSD；
#   - 绑定 05c6:9063 模组，等 usb0，ifup Wan5G；
#   - 最多 5 次、整个窗口最多 600 秒；
#   - 成功：保留绑定，use-5g 放行热插拔；
#   - 失败/缺少 SIM：5 次或 10 分钟后解绑并停止，写 gaveup，之后不再重拨，
#     直到下次开机或手动运行。
# 测试：WAN5G_DRY=1 WAN5G_INTERVAL=0 WAN5G_MAX=5 /usr/sbin/wan5g-boot-guard.sh
# =============================================================================
STATE=/var/run/5g-quarantine
LOG=/root/boot-logs/5g.log
GAVEUP=/var/run/wan5g-boot.gaveup
mkdir -p "$STATE" /root/boot-logs

log() {
	printf '[%s +%ss] %s\n' "$(date '+%F %T')" "$(cut -d. -f1 /proc/uptime 2>/dev/null)" "$*" >> "$LOG"
	logger -t 5g-boot "$*" 2>/dev/null
}

find_dev() {
	local d
	for d in /sys/bus/usb/devices/*; do
		[ -e "$d/idVendor" ] || continue
		[ "$(cat "$d/idVendor" 2>/dev/null)" = "05c6" ] || continue
		[ "$(cat "$d/idProduct" 2>/dev/null)" = "9063" ] || continue
		basename "$d"
		return 0
	done
	return 1
}

wan5g_up() {
	ifstatus Wan5G 2>/dev/null | grep -q '"up": *true' &&
		ip -4 -o addr show usb0 2>/dev/null | grep -q 'inet '
}

# 5G 模组重新绑定后，顺便确认 x55 管理面板公网入口已恢复。
# 该面板依赖 usb0；5g-quarantine 会在开机阶段先解绑模组，因此不能在
# dsh-boot-verify 的早期自检里判定它失败。
x55_ready_log() {
	local i=0 code4 code6
	while [ "$i" -lt 15 ]; do
		code4=$(curl -4 -s -o /dev/null -m 6 -w '%{http_code}' https://x55.example.com/ 2>/dev/null)
		code6=$(curl -6 -s -o /dev/null -m 6 -w '%{http_code}' https://x55.example.com/ 2>/dev/null)
		if [ "$code4" != "000" ] && [ "$code4" != "" ] && [ "$code6" != "000" ] && [ "$code6" != "" ]; then
			log "x55 管理面板公网入口已就绪（IPv4 $code4 / IPv6 $code6）"
			return 0
		fi
		i=$((i + 1))
		sleep 2
	done
	log "x55 管理面板公网入口暂未就绪（IPv4 ${code4:-000} / IPv6 ${code6:-000}）"
	return 1
}

[ -f /var/run/wan5g-boot.disabled ] && exit 0
if [ -f "$GAVEUP" ]; then
	log "Wan5G 本次开机已停止重拨（gaveup 已存在）"
	exit 0
fi

touch "$STATE/use-5g"
if wan5g_up; then
	log "Wan5G 已在用（usb0 有 IPv4），保留绑定"
	rm -f "$STATE/quarantined" "$GAVEUP"
	x55_ready_log
	exit 0
fi

MAX=${WAN5G_MAX:-5}
INTERVAL=${WAN5G_INTERVAL:-45}
WINDOW=${WAN5G_WINDOW:-600}
DRY=${WAN5G_DRY:-0}
START=$(date +%s)
n=0
dev=""

while [ "$n" -lt "$MAX" ]; do
	now=$(date +%s)
	if [ $((now - START)) -ge "$WINDOW" ]; then
		log "Wan5G 10 分钟窗口已到（已尝试 $n 次），停止"
		break
	fi
	n=$((n + 1))
	dev=$(find_dev)
	if [ -z "$dev" ]; then
		log "Wan5G 第 $n/$MAX 次：未找到 05c6:9063 模组，等待 ${INTERVAL}s"
		sleep "$INTERVAL"
		continue
	fi

	log "Wan5G 第 $n/$MAX 次：绑定 $dev 并 ifup Wan5G"
	if [ "$DRY" != "1" ]; then
		echo "$dev" > /sys/bus/usb/drivers/usb/bind 2>/dev/null
	fi

	# 等 usb0 出现
	i=0
	while [ "$i" -lt 20 ]; do
		if [ "$DRY" = "1" ] || ip link show usb0 >/dev/null 2>&1; then
			break
		fi
		sleep 1
		i=$((i + 1))
	done
	[ "$DRY" = "1" ] || ip link show usb0 >/dev/null 2>&1 || {
		log "Wan5G 第 $n 次：usb0 未出现"
	}

	if [ "$DRY" = "1" ] || ip link show usb0 >/dev/null 2>&1; then
		if [ "$DRY" != "1" ]; then
			timeout 30 ifup Wan5G >/dev/null 2>&1
		fi
		i=0
		while [ "$i" -lt 30 ]; do
			if [ "$DRY" = "1" ] || wan5g_up; then
				break
			fi
			sleep 1
			i=$((i + 1))
		done
		if [ "$DRY" = "1" ]; then
			log "Wan5G 第 $n 次：DRY 模式流程完成（未实际绑定/拨号）"
		elif wan5g_up; then
			log "Wan5G 拨号成功（第 $n/$MAX 次），保留绑定"
			rm -f "$STATE/quarantined" "$GAVEUP"
			x55_ready_log
			exit 0
		fi
	fi

	log "Wan5G 第 $n 次失败，解绑并等待 ${INTERVAL}s"
	if [ "$DRY" != "1" ] && [ -n "$dev" ]; then
		echo "$dev" > /sys/bus/usb/drivers/usb/unbind 2>/dev/null
	fi
	sleep "$INTERVAL"
done

now=$(date +%s)
log "Wan5G 已尝试 $n/$MAX 次（窗口 $((now - START))s），停止重拨并解绑"
rm -f "$STATE/use-5g"
if [ "$DRY" != "1" ] && [ -n "$dev" ]; then
	echo "$dev" > /sys/bus/usb/drivers/usb/unbind 2>/dev/null
fi
touch "$GAVEUP"
log "x55 管理面板不可用：5G 模组未成功绑定"
exit 1
