#!/bin/sh
# WiFi 信道一键修复
# 扫描周边 AP，为三个射频（2.4G / 5G / Game）选择最空闲的信道
# 用法: wifi-channel-repair.sh [--dry-run]

DRY=0
[ "$1" = "--dry-run" ] && DRY=1

LOG="/var/log/wifi-channel-repair.log"
STATE="/var/run/wifi-channel.json"

log() { echo "[$(date '+%F %T')] $*" | tee -a "$LOG"; }

# 找到 SSID 与 radio 的映射
ssid_of() {
	local radio="$1" n
	for n in 0 1 2 3; do
		d="$(uci -q get wireless.ath$n.device)"
		[ "$d" = "$radio" ] && { uci -q get wireless.ath$n.ssid; return; }
	done
}
channel_of() { uci -q get "wireless.$1.channel" 2>/dev/null; }
band_of() { uci -q get "wireless.$1.band" 2>/dev/null; }

# 扫描：返回 "channel count" 列表
scan_2g() {
	iw dev 2>/dev/null | awk '/Interface/{i=$2} i==IFACE{}'
	# 用无线扫描接口
	local ifname=""
	for i in ath0 wifi0; do
		[ -d "/sys/class/net/$i" ] && ifname=$i && break
	done
	[ -n "$ifname" ] || return
	iw dev "$ifname" scan 2>/dev/null | awk '/DS Parameter set: channel/{print $NF}'
}

scan_5g() {
	local ifname=""
	for i in ath1 wifi1; do
		[ -d "/sys/class/net/$i" ] && ifname=$i && break
	done
	[ -n "$ifname" ] || return
	iw dev "$ifname" scan 2>/dev/null | sed -n 's/^ *\* primary channel: *\([0-9]*\)/\1/p'
}

# 统计每个信道被占用次数
count_channels() {
	local list="$1"
	echo "$list" | grep -E '^[0-9]+$' | sort -n | uniq -c | awk '{print $2" "$1}'
}

# 2.4G 推荐信道：1/6/11 三个非重叠信道中选最空闲
pick_2g() {
	local counts="$1"
	local best=1 bestc=999 c v
	for c in 1 6 11; do
		v=$(echo "$counts" | awk -v ch=$c '$1==ch{print $2}')
		[ -z "$v" ] && v=0
		# 考虑邻频干扰：±4 内都计入
		local total=$v
		for n in $(echo "$counts" | awk '{print $1}'); do
			local d=$((n - c)); [ $d -lt 0 ] && d=$((-d))
			if [ $d -le 4 ] && [ $n -ne $c ]; then
				local w=$(echo "$counts" | awk -v ch=$n '$1==ch{print $2}')
				total=$((total + w / 2))
			fi
		done
		if [ $total -lt $bestc ]; then bestc=$total; best=$c; fi
	done
	echo "$best"
}

# 5G 推荐信道：从常用 5G 信道里选最空闲
pick_5g() {
	local counts="$1"
	local cands="36 40 44 48 149 153 157 161"
	local best=36 bestc=999 c v
	for c in $cands; do
		v=$(echo "$counts" | awk -v ch=$c '$1==ch{print $2}')
		[ -z "$v" ] && v=0
		if [ $v -lt $bestc ]; then bestc=$v; best=$c; fi
	done
	echo "$best"
}

log "=== WiFi 信道扫描开始 ==="

S2=$(scan_2g)
S5=$(scan_5g)
C2=$(count_channels "$S2")
C5=$(count_channels "$S5")

NEW0=$(pick_2g "$C2")
NEW1=$(pick_5g "$C5")
# Game 频段与 5G 错开，避免两个射频同信道
if [ "$NEW1" = "149" ]; then NEW2=36; else NEW2=149; fi

CUR0=$(channel_of wifi0)
CUR1=$(channel_of wifi1)
CUR2=$(channel_of wifi2)

log "2.4G 当前=$CUR0 建议=$NEW0"
log "5G   当前=$CUR1 建议=$NEW1"
log "Game 当前=$CUR2 建议=$NEW2"

CHANGED=0
[ "$CUR0" != "$NEW0" ] && CHANGED=1
[ "$CUR1" != "$NEW1" ] && CHANGED=1
[ "$CUR2" != "$NEW2" ] && CHANGED=1

if [ $DRY -eq 1 ]; then
	log "DRY-RUN: 不应用改动"
else
	uci -q set wireless.wifi0.channel="$NEW0"
	uci -q set wireless.wifi1.channel="$NEW1"
	uci -q set wireless.wifi2.channel="$NEW2"
	uci -q commit wireless
	if [ $CHANGED -eq 1 ]; then
		log "应用新信道，重启无线"
		wifi reload >/dev/null 2>&1
		sleep 8
	else
		log "信道已是最优，无需改动"
	fi
fi

# 输出状态 JSON
printf '{"updated":"%s","radios":[{"radio":"wifi0","band":"2.4G","current":%s,"recommended":%s,"ssid":"%s"},{"radio":"wifi1","band":"5G","current":%s,"recommended":%s,"ssid":"%s"},{"radio":"wifi2","band":"Game","current":%s,"recommended":%s,"ssid":"%s"}],"changed":%s}' \
	"$(date '+%F %T')" "$CUR0" "$NEW0" "$(ssid_of wifi0)" "$CUR1" "$NEW1" "$(ssid_of wifi1)" "$CUR2" "$NEW2" "$(ssid_of wifi2)" "$CHANGED" > "$STATE"

log "=== 完成 ==="
cat "$STATE"
