#!/bin/sh
# =============================================================================
# 开机隔离 5G 模组 VOS_5G (05c6:9063)
#
# 背景：该模组在 SIM 未初始化时会每 ~2 秒 USB 重枚举一次；root 的 overlay 是
# SanDisk USB SSD，和模组挂在同一个 xHCI hub 上，重枚举会拖慢/卡住 SSD I/O，
# 是开机前 10 分钟卡顿的主要嫌疑。这里只把模组从 usb 驱动上解绑（不改配置、
# 不删驱动），让启动阶段 USB 总线稳定；5g-probe.sh 会定时重新绑定探测，
# SIM/上行恢复后自动保留。
# =============================================================================
STATE=/var/run/5g-quarantine
LOG=/root/boot-logs/5g.log
mkdir -p "$STATE" /root/boot-logs

log() {
	printf '[%s +%ss] %s\n' "$(date '+%F %T')" "$(cut -d. -f1 /proc/uptime 2>/dev/null)" "$*" >> "$LOG"
	logger -t 5g-quarantine "$*" 2>/dev/null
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

# 设备可能比 S00 稍晚枚举，重试几次
dev=""
i=0
while [ "$i" -lt 10 ]; do
	dev=$(find_dev) && break
	sleep 1
	i=$((i + 1))
done
if [ -z "$dev" ]; then
	log "未找到 05c6:9063 5G 模组，跳过隔离"
	touch "$STATE/not-found"
	exit 0
fi

if echo "$dev" > /sys/bus/usb/drivers/usb/unbind 2>/dev/null; then
	log "已隔离 5G 模组 $dev（USB 解绑），避免重枚举拖慢 USB SSD"
	touch "$STATE/quarantined"
else
	# 已经解绑时写 unbind 会报 No such device，属正常
	log "5G 模组 $dev 当前未绑定（已隔离）"
	touch "$STATE/quarantined"
fi
