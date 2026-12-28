#!/bin/sh
# =============================================================================
# 5G 模组探测：把 05c6:9063 重新绑定，等 usb0 拿到地址并验证真的能出网。
#   - 能出网：保留绑定、ifup Wan5G，删除隔离标记；
#   - 不能出网（SIM 未初始化等）：重新解绑，继续隔离，等下一次探测。
# 用法：5g-probe.sh [auto]   auto 仅用于 cron，行为相同。
# =============================================================================
STATE=/var/run/5g-quarantine
LOG=/root/boot-logs/5g.log
mkdir -p "$STATE" /root/boot-logs

log() {
	printf '[%s +%ss] %s\n' "$(date '+%F %T')" "$(cut -d. -f1 /proc/uptime 2>/dev/null)" "$*" >> "$LOG"
	logger -t 5g-probe "$*" 2>/dev/null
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

usb0_up() {
	ip -4 -o addr show usb0 2>/dev/null | grep -q 'inet '
}

usb0_online() {
	usb0_up && ping -I usb0 -c 1 -W 2 223.5.5.5 >/dev/null 2>&1
}

# 已经在用且真的能出网：不再折腾
if usb0_online; then
	log "5G 已可用（usb0 有地址且能出网），保持现状"
	rm -f "$STATE/quarantined"
	exit 0
fi

dev=$(find_dev)
if [ -z "$dev" ]; then
	log "未找到 05c6:9063，无法探测"
	exit 1
fi

log "开始探测 5G 模组 $dev"
touch "$STATE/probe"
trap 'rm -f "$STATE/probe"' EXIT INT TERM
if ! echo "$dev" > /sys/bus/usb/drivers/usb/bind 2>/dev/null; then
	# 已经绑定也会报错，继续按已绑定处理
	log "绑定 $dev 返回非 0（可能已绑定），继续等待 usb0"
fi

i=0
while [ "$i" -lt 25 ]; do
	usb0_up && break
	sleep 1
	i=$((i + 1))
done

if usb0_online; then
	log "5G 探测成功：usb0 有地址且能出网，保留绑定"
	rm -f "$STATE/quarantined"
	ifup Wan5G >/dev/null 2>&1
	exit 0
fi

log "5G 仍不可用（SIM/上行未就绪），重新隔离"
echo "$dev" > /sys/bus/usb/drivers/usb/unbind 2>/dev/null
touch "$STATE/quarantined"
exit 1
