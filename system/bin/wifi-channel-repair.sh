#!/bin/sh
# WiFi 信道一键修复
# 扫描周边 AP，为三个射频（2.4G / 5G / Game）选择最空闲的信道
# 用法: wifi-channel-repair.sh [--dry-run] [--ht80]
#
# 定时任务：/etc/crontabs/root 每天 04:00 调用本脚本；面板“每日自动巡检”开关维护该 cron。
# 面板“一键修复信道”与每日巡检共用本脚本，不另起一套逻辑。
#
# 注意：本机两块 5G 射频的硬件频段不同，必须分别选信道：
#   wifi1 / phy2 只支持 UNII-1/2（36-64）
#   wifi2 / phy3 只支持 UNII-2C/3（100-165）
# 旧版把两个射频当成“36/149 可互换”是 2026-12-30 事故的根因。

DRY=0
HT80=0
for arg in "$@"; do
	case "$arg" in
		--dry-run) DRY=1 ;;
		--ht80) HT80=1 ;;
	esac
done

LOG="/var/log/wifi-channel-repair.log"
STATE="/var/run/wifi-channel.json"

# 与看门狗/其他 WiFi 操作互斥：整个扫描+切换期间持有操作锁。
# 看门狗取不到锁会跳过本周期，避免 2027-01-01 那样与 wifi reload 抢操作。
exec 8>/var/run/wifi-op.lock
if ! flock -w 300 8; then
	echo "[$(date '+%F %T')] 已有 WiFi 操作在进行，跳过本次信道扫描" | tee -a "$LOG"
	exit 0
fi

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
scan_iface() {
	local ifname="" i out attempt
	for i in $1; do
		[ -d "/sys/class/net/$i" ] && ifname=$i && break
	done
	[ -n "$ifname" ] || return
	# 高段 wifi2 偶尔一次扫不到邻频 AP，空结果重试最多 3 次，
	# 避免每日巡检固定跳过 Game 射频。
	attempt=1
	while [ "$attempt" -le 3 ]; do
		out=$(iw dev "$ifname" scan 2>/dev/null | awk '
			/^BSS / { if (ch != "") { print ch; ch="" } }
			/DS Parameter set: channel/ { if (ch == "") { ch=$NF } }
			/\* primary channel:/ { if (ch == "") { ch=$NF } }
			END { if (ch != "") print ch }
		')
		[ -n "$out" ] && { echo "$out"; return 0; }
		[ "$attempt" -lt 3 ] && sleep 2
		attempt=$((attempt + 1))
	done
}

scan_2g() { scan_iface "ath0 wifi0"; }
scan_5g_low() { scan_iface "ath1 wifi1"; }
scan_5g_high() { scan_iface "ath2 wifi2"; }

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

# 在给定的候选信道里选被占用最少的
pick_from() {
	local counts="$1"; shift
	local best="" bestc=999 c v
	for c in "$@"; do
		v=$(echo "$counts" | awk -v ch=$c '$1==ch{print $2}')
		[ -z "$v" ] && v=0
		if [ -z "$best" ] || [ "$v" -lt "$bestc" ]; then
			bestc=$v; best=$c
		fi
	done
	[ -n "$best" ] && echo "$best"
}

# 本机每块 5G 射频可用的非 DFS 信道：
# - wifi1/phy2 的 36-64 中选 36/40/44/48；HT160 时强制 36。
# - wifi2/phy3 的 100-165 中选非 DFS 的 149/153/157/161。
PICK_5G_LOW="36 40 44 48"
PICK_5G_HIGH="149 153 157 161"

log "=== WiFi 信道扫描开始 ==="

S2=$(scan_2g)
S5L=$(scan_5g_low)
S5H=$(scan_5g_high)
C2=$(count_channels "$S2")
C5L=$(count_channels "$S5L")
C5H=$(count_channels "$S5H")

CUR0=$(channel_of wifi0)
CUR1=$(channel_of wifi1)
CUR2=$(channel_of wifi2)

SCAN_OK=1
[ -n "$C2" ] && [ -n "$C5L" ] || SCAN_OK=0
if [ "$SCAN_OK" = "1" ]; then
	NEW0=$(pick_2g "$C2")
	if [ "$HT80" != "1" ] && [ "$(uci -q get wireless.wifi1.htmode 2>/dev/null)" = "HT160" ]; then
		# HT160 只能落在 36-64 整块，主信道固定 36
		NEW1=36
	else
		NEW1=$(pick_from "$C5L" $PICK_5G_LOW)
	fi
	if [ -n "$C5H" ]; then
		NEW2=$(pick_from "$C5H" $PICK_5G_HIGH)
	else
		NEW2=$CUR2
		log "Game(高段 wifi2) 扫描无有效数据，保持当前信道"
	fi
	# 双保险：禁止把高段信道写给 wifi1，也禁止把低段信道写给 wifi2
	case " $PICK_5G_LOW " in
		*" $NEW1 "*) ;;
		*) log "wifi1 候选信道 $NEW1 不在低段支持范围，保持当前信道 $CUR1"; NEW1=$CUR1 ;;
	esac
	case " $PICK_5G_HIGH " in
		*" $NEW2 "*) ;;
		*) log "wifi2 候选信道 $NEW2 不在高段支持范围，保持当前信道 $CUR2"; NEW2=$CUR2 ;;
	esac
else
	NEW0=$CUR0
	NEW1=$CUR1
	NEW2=$CUR2
	log "扫描无有效数据，保持当前信道（不切换）"
fi

log "2.4G 当前=$CUR0 建议=$NEW0"
log "5G(wifi1/低段) 当前=$CUR1 建议=$NEW1"
log "Game(wifi2/高段) 当前=$CUR2 建议=$NEW2"

CHANGED=0
if [ "$SCAN_OK" = "1" ]; then
	[ "$CUR0" != "$NEW0" ] && CHANGED=1
	[ "$CUR1" != "$NEW1" ] && CHANGED=1
	[ "$CUR2" != "$NEW2" ] && CHANGED=1
	if [ "$HT80" = "1" ]; then
		[ "$(uci -q get wireless.wifi1.htmode 2>/dev/null)" != "HT80" ] && CHANGED=1
		[ "$(uci -q get wireless.wifi2.htmode 2>/dev/null)" != "HT80" ] && CHANGED=1
	fi
fi

if [ $DRY -eq 1 ]; then
	log "DRY-RUN: 不应用改动"
elif [ "$SCAN_OK" != "1" ]; then
	log "SCAN-EMPTY: 不应用改动"
else
	uci -q set wireless.wifi0.channel="$NEW0"
	uci -q set wireless.wifi1.channel="$NEW1"
	uci -q set wireless.wifi2.channel="$NEW2"
	if [ "$HT80" = "1" ]; then
		uci -q set wireless.wifi1.htmode=HT80
		uci -q set wireless.wifi2.htmode=HT80
	fi
	uci -q commit wireless
	if [ $CHANGED -eq 1 ]; then
		log "应用新信道/频宽，重启无线"
		/usr/sbin/wifi-op.sh 240 held wifi reload >/dev/null 2>&1 8>&-
		rc=$?
		[ "$rc" -ne 0 ] && log "wifi reload 返回 $rc（可能超时或失败，残留锁已清理）"
		sleep 8
	else
		log "信道/频宽已较优，无需改动"
	fi
fi

# 应用后重新读取当前信道，避免状态文件继续显示旧值
if [ "$DRY" -eq 0 ] && [ "$SCAN_OK" = "1" ] && [ "$CHANGED" -eq 1 ]; then
	CUR0=$(channel_of wifi0)
	CUR1=$(channel_of wifi1)
	CUR2=$(channel_of wifi2)
fi

# 输出状态 JSON
printf '{"updated":"%s","scan_ok":%s,"ht80_requested":%s,"radios":[{"radio":"wifi0","band":"2.4G","current":%s,"recommended":%s,"ssid":"%s","htmode":"%s"},{"radio":"wifi1","band":"5G","current":%s,"recommended":%s,"ssid":"%s","htmode":"%s"},{"radio":"wifi2","band":"Game","current":%s,"recommended":%s,"ssid":"%s","htmode":"%s"}],"changed":%s}' \
	"$(date '+%F %T')" "$SCAN_OK" "$HT80" "$CUR0" "$NEW0" "$(ssid_of wifi0)" "$(uci -q get wireless.wifi0.htmode 2>/dev/null)" "$CUR1" "$NEW1" "$(ssid_of wifi1)" "$(uci -q get wireless.wifi1.htmode 2>/dev/null)" "$CUR2" "$NEW2" "$(ssid_of wifi2)" "$(uci -q get wireless.wifi2.htmode 2>/dev/null)" "$CHANGED" > "$STATE"

log "=== 完成 ==="
cat "$STATE"
