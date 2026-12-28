#!/bin/sh
# wan-scheduler.sh — 三线延迟加权调度器（OpenWrt / QWRT）
#
# 目标：
#   1) 不重启 mwan3，按每条线路的真实延迟动态调整 mwan3 成员权重；
#   2) 健康探测独立于 mwan3：用专用 fwmark/路由表把探测包真正从指定 WAN 发出，
#      这样 Wan5G(usb0) 也能被正确探测（mwan3 自带的 SO_BINDTODEVICE 方式在 usb0 上会选错源地址）；
#   3) 新连接按权重分流：延迟越低权重越高；多线程/多连接下载自然把带宽叠加到所有在线线路；
#   4) 线路不健康时权重降为 0（不进新连接），恢复后自动重新纳入。
#
# 由 cron 每分钟执行一次；不调用 mwan3 restart，只做两件事：
#   a. uci 写入成员权重（仅变化较大时提交，减少 flash 写入）
#   b. 调用 mwan3 的 mwan3_set_policies_iptables 原地重建策略链
#
# 状态：/var/run/wan-scheduler.json（同时写一份 /var/run/mwan3-latency.json 兼容旧面板）
# 日志：/var/log/wan-scheduler.log

PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH

LOG=/var/log/wan-scheduler.log
STATE=/var/run/wan-scheduler.json
OLD_STATE=/var/run/mwan3-latency.json
STATE_DIR=/var/run/wan-scheduler
LOCK=/var/run/wan-scheduler.lock
TMP=/tmp/wan-sched.$$

# 线路 -> 设备/路由表/测量标记
# 测量标记必须落在 mwan3 的 mmx_mask(0x3f00) 内且不与 mwan3 已用值冲突：
#   0x3a00 / 0x3b00 / 0x3c00 是 mwan3 未使用的三个值。
IFACES="Wan10010 Wan10086 Wan5G"

NODE_HOST="gdcm.gdsxrk.com"
NODE_PORT="32321"
# 延迟权重：比例上限 0.40~1.00（最好线路最多拿到最差线路 2.5 倍权重，
# 既体现“延迟择优”，又保证多线程下载时每条在线线路都有份额）
RATIO_MIN="0.40"
# 权重为 0 的健康状态（连续 2 次探测失败才切换，避免抖动）
FAIL_NEED=2
RECOVER_NEED=2
# 家用宽带正常情况下 200~500ms 已经算很差
SCORE_BAD=900

log() {
	echo "[$(date '+%F %T')] $*" >>"$LOG"
}

# 日志超过 512KB 截断
if [ -f "$LOG" ] && [ "$(wc -c <"$LOG" 2>/dev/null)" -gt 524288 ]; then
	mv -f "$LOG" "$LOG.1"
fi

mkdir -p "$STATE_DIR"

# 防止重叠执行
if ! mkdir "$LOCK" 2>/dev/null; then
	# 锁超过 5 分钟视为残留
	if [ -d "$LOCK" ] && [ "$(($(date +%s) - $(stat -c %Y "$LOCK" 2>/dev/null || echo 0)))" -gt 300 ]; then
		rmdir "$LOCK" 2>/dev/null
		mkdir "$LOCK" 2>/dev/null || exit 0
	else
		exit 0
	fi
fi
trap 'rmdir "$LOCK" 2>/dev/null; rm -rf "$TMP"' EXIT

iface_dev() {
	case "$1" in
		Wan10010) echo "pppoe-Wan10010" ;;
		Wan10086) echo "pppoe-Wan10086" ;;
		Wan5G) echo "usb0" ;;
	esac
}

iface_table() {
	case "$1" in
		Wan10010) echo 91 ;;
		Wan10086) echo 92 ;;
		Wan5G) echo 93 ;;
	esac
}

iface_mark() {
	case "$1" in
		Wan10010) echo 0x3a00 ;;
		Wan10086) echo 0x3b00 ;;
		Wan5G) echo 0x3c00 ;;
	esac
}

iface_rulepref() {
	case "$1" in
		Wan10010) echo 9101 ;;
		Wan10086) echo 9102 ;;
		Wan5G) echo 9103 ;;
	esac
}

# usb0 在 mwan3 里的表号固定是 3，PPPoE 是 1/2；用于从 mwan3 路由表取网关
iface_mwan3_table() {
	case "$1" in
		Wan10010) echo 1 ;;
		Wan10086) echo 2 ;;
		Wan5G) echo 3 ;;
	esac
}

# mwan3 实际使用的线路 mark（和 mmx_mask 0x3f00 对应）
iface_mwan3_mark() {
	case "$1" in
		Wan10010) echo 0x100 ;;
		Wan10086) echo 0x200 ;;
		Wan5G) echo 0x300 ;;
	esac
}

# sing-box 的出站 socket 由 mwan3 在 OUTPUT 打上线路 mark；内核重路由会保留
# 初始路由选出的源地址（默认 WAN 的 IP），因此必须按 mark 做 SNAT，
# 否则发往非默认 WAN 的包会带错误源地址，回程走回默认 WAN，无法叠加带宽。
setup_snat() {
	local iface ip mark
	iptables -t nat -N WAN_SNAT 2>/dev/null
	iptables -t nat -F WAN_SNAT 2>/dev/null
	for iface in $IFACES; do
		ip=$(iface_src "$iface")
		[ -n "$ip" ] || continue
		mark=$(iface_mwan3_mark "$iface")
		iptables -t nat -A WAN_SNAT -m mark --mark "$mark/0x3f00" -m addrtype --src-type LOCAL -j SNAT --to-source "$ip" 2>/dev/null
	done
	iptables -t nat -C POSTROUTING -j WAN_SNAT 2>/dev/null || iptables -t nat -I POSTROUTING 1 -j WAN_SNAT 2>/dev/null
}

# 取接口 IPv4 地址
iface_src() {
	local dev
	dev=$(iface_dev "$1")
	ip -4 -o addr show dev "$dev" 2>/dev/null | awk '{for(i=1;i<=NF;i++){if($i=="inet"){print $(i+1);exit}}}' | cut -d/ -f1
}

# 取网关：PPPoE 的 peer，或路由表里的 default via
iface_gw() {
	local iface dev peer gw
	iface=$1
	dev=$(iface_dev "$iface")
	peer=$(ip -4 -o addr show dev "$dev" 2>/dev/null | sed -n 's/.* peer \([0-9.]*\)\/.*/\1/p' | head -1)
	if [ -n "$peer" ]; then
		echo "$peer"
		return
	fi
	gw=$(ip route show table "$(iface_mwan3_table "$iface")" 2>/dev/null | awk '/^default/ {for(i=1;i<=NF;i++) if($i=="via"){print $(i+1);exit}}')
	[ -n "$gw" ] || gw=$(ip route show 2>/dev/null | awk -v d="$dev" '/^default/ {for(i=1;i<=NF;i++) if($i=="dev" && $(i+1)==d){for(j=1;j<=NF;j++) if($j=="via"){print $(j+1);exit}}}')
	[ -n "$gw" ] || { [ "$iface" = "Wan5G" ] && gw="192.168.225.1"; }
	echo "$gw"
}

# 建立独立测量路由表和规则（幂等）
setup_routes() {
	local iface dev src gw tbl mark pref
	# 不要删除 pref 9001/9002/9003：TUN 模式下这些是 sing-box
	# auto_route 添加的策略规则（lookup 2022 / main 等），删掉会让局域网
	# 去往海外的流量回落到主路由表，绕开 OpenBox。本脚本自己的测量规则
	# 使用 9101-9103，和上面的窗口不重叠。
	for iface in $IFACES; do
		dev=$(iface_dev "$iface")
		ip link show "$dev" >/dev/null 2>&1 || continue
		src=$(iface_src "$iface")
		gw=$(iface_gw "$iface")
		tbl=$(iface_table "$iface")
		mark=$(iface_mark "$iface")
		pref=$(iface_rulepref "$iface")
		[ -n "$src" ] || continue
		# 只在目标不一致时改路由/规则。此前每分钟无条件删了再加 9101-9103，
		# 会让 tailscaled 每分钟报 "ip rule deleted"，也会在删掉到加回之间
		# 短暂丢失按 WAN 出口的路由，节点流量可能偶发走错线路。
		want="default via $gw dev $dev src $src"
		have=$(ip route show table "$tbl" 2>/dev/null | awk '$1=="default" {print; exit}')
		if [ "$have" != "$want" ]; then
			ip route replace default via "$gw" dev "$dev" src "$src" table "$tbl" 2>/dev/null
		fi
		have_rule=$(ip rule show 2>/dev/null | awk -v p="$pref:" '$1==p {print; exit}')
		if ! printf '%s\n' "$have_rule" | grep -q "fwmark $mark/0x3f00 lookup $tbl"; then
			ip rule del pref "$pref" 2>/dev/null
			ip rule add pref "$pref" fwmark "$mark/0x3f00" table "$tbl" 2>/dev/null
		fi
	done
	# Wan5G 拨号统一由 wan5g-boot-guard 限次处理（最多 5 次/10 分钟），
	# 这里不再 ifup，避免绕过 5 次上限。
	setup_snat
}

# 需要 root / 依赖
[ -x /usr/sbin/mwan3 ] || true
[ -f /lib/mwan3/common.sh ] || { log "mwan3 未安装，退出"; exit 1; }

case "$1" in
	--setup-routes)
		mkdir -p "$STATE_DIR"
		setup_routes
		exit 0
		;;
esac

setup_routes

mkdir -p "$TMP"

# ---------- 探测 ----------
# 1) 国内延迟/丢包：libwrap + 专用 mark，保证从指定 WAN 发出
probe_dom() {
	local iface dev src mark out loss avg
	iface=$1
	dev=$(iface_dev "$iface")
	src=$(iface_src "$iface")
	mark=$(iface_mark "$iface")
	[ -n "$src" ] || { echo "0 100"; return; }
	out=$(FAMILY=ipv4 DEVICE="$dev" SRCIP="$src" FWMARK="$mark" \
		LD_PRELOAD=/lib/mwan3/libwrap_mwan3_sockopt.so.1.0 \
		ping -n -c 2 -W 1 -s 56 -q 223.5.5.5 2>/dev/null)
	loss=$(echo "$out" | sed -n 's/.* \([0-9]\+\)% packet loss.*/\1/p' | head -1)
	avg=$(echo "$out" | sed -n 's/.*= [0-9.]*\/\([0-9.]*\)\/[0-9.]*.*/\1/p' | head -1)
	[ -n "$loss" ] || loss=100
	[ -n "$avg" ] || avg=0
	avg=$(awk -v v="$avg" 'BEGIN{printf "%d", v+0.5}')
	loss=$(awk -v v="$loss" 'BEGIN{printf "%d", v+0.5}')
	echo "$avg $loss"
}

# 2) 到机场中转节点的 TCP 连接延迟（分段测：每个 WAN 并行）
probe_node() {
	local iface node_ip dev src mark t
	iface=$1
	node_ip=$2
	dev=$(iface_dev "$iface")
	src=$(iface_src "$iface")
	mark=$(iface_mark "$iface")
	[ -n "$src" ] && [ -n "$node_ip" ] || { echo 0; return; }
	t=$(FAMILY=ipv4 DEVICE="$dev" SRCIP="$src" FWMARK="$mark" \
		LD_PRELOAD=/lib/mwan3/libwrap_mwan3_sockopt.so.1.0 \
		curl -k -sS -m 3 --connect-timeout 2 \
		--resolve "$NODE_HOST:$NODE_PORT:$node_ip" \
		-o /dev/null -w '%{time_connect}' \
		"https://$NODE_HOST:$NODE_PORT/" 2>/dev/null)
	[ -n "$t" ] || t=0
	echo "$t"
}

node_ip=$(nslookup "$NODE_HOST" 127.0.0.1 2>/dev/null | sed -n 's/.*Address [0-9]*: \([0-9.]*\).*/\1/p' | head -1)
[ -n "$node_ip" ] || node_ip=$(nslookup "$NODE_HOST" 223.5.5.5 2>/dev/null | sed -n 's/.*Address [0-9]*: \([0-9.]*\).*/\1/p' | head -1)

for iface in $IFACES; do
	( probe_dom "$iface" >"$TMP/dom.$iface" ) &
done
wait

for iface in $IFACES; do
	( probe_node "$iface" "$node_ip" >"$TMP/node.$iface" ) &
done
wait

# ---------- 计算 ----------
: >"$TMP/rows"
for iface in $IFACES; do
	dom=$(cat "$TMP/dom.$iface" 2>/dev/null)
	dom_rtt=${dom%% *}
	dom_loss=${dom##* }
	node_t=$(cat "$TMP/node.$iface" 2>/dev/null)
	[ -n "$node_t" ] || node_t=0
	node_ms=$(awk -v t="$node_t" 'BEGIN{printf "%d", t*1000+0.5}')

	# 分数以线路国内 RTT 为主：节点 TCP 握手只用于判断“这条线路到节点通不通”，
	# 不直接参与权重——大流量下载时探测报文会在队列里排队，握手延迟会被放大，
	# 若拿它算权重会导致权重被自己的测速流量带偏。
	if [ "$node_ms" -gt 0 ]; then
		score=$dom_rtt
	else
		score=$(awk -v a="$dom_rtt" 'BEGIN{printf "%d", a*1.5+0.5}')
	fi
	[ "$dom_rtt" -gt 0 ] || score=9999
	[ "$dom_loss" -ge 67 ] && score=9999
	[ "$score" -gt 9999 ] && score=9999

	# 指数平滑，避免单次抖动导致权重频繁跳变
	prev_score=$(cat "$STATE_DIR/$iface.score" 2>/dev/null)
	case "$prev_score" in ''|*[!0-9]*) prev_score="" ;; esac
	if [ -n "$prev_score" ] && [ "$prev_score" -lt 9999 ] && [ "$score" -lt 9999 ]; then
		score=$(awk -v a="$prev_score" -v b="$score" 'BEGIN{printf "%d", a*0.5+b*0.5+0.5}')
	fi
	echo "$score" >"$STATE_DIR/$iface.score"

	# mwan3 自己的在线状态（状态文件优先）
	mw=$(cat "/var/run/mwan3track/$iface/STATUS" 2>/dev/null)
	[ -n "$mw" ] || mw="unknown"

	echo "$iface $dom_rtt $dom_loss $node_ms $score $mw" >>"$TMP/rows"
done

best=$(awk '{if($5<best||best=="") {best=$5}} END{print best}' "$TMP/rows")
[ -n "$best" ] || best=9999

# 健康判定（含 2 次确认的滞回）
: >"$TMP/w"
for iface in $IFACES; do
	row=$(awk -v n="$iface" '$1==n {print}' "$TMP/rows")
	set -- $row
	dom_rtt=$2 dom_loss=$3 node_ms=$4 score=$5 mw=$6

	prev_state=$(cat "$STATE_DIR/$iface.state" 2>/dev/null)
	prev_cnt=$(cat "$STATE_DIR/$iface.cnt" 2>/dev/null)
	[ -n "$prev_state" ] || prev_state=up
	[ -n "$prev_cnt" ] || prev_cnt=0

	healthy=1
	[ "$score" -ge 9999 ] && healthy=0
	# 国内能通但节点连不上：不直接判死，但分数已经惩罚
	if [ "$healthy" = 1 ] && [ "$dom_loss" -ge 67 ]; then
		healthy=0
	fi
	# 记录本次原始探测结果：状态切换可以有滞回，但权重必须“失败即 0”，
	# 否则 Wan5G 掉线瞬间仍可能分到新连接（这是之前卡顿的主因之一）。
	raw_ok=$healthy

	if [ "$healthy" = 0 ]; then
		if [ "$prev_state" = "up" ]; then
			prev_cnt=$((prev_cnt + 1))
			if [ "$prev_cnt" -lt "$FAIL_NEED" ]; then
				healthy=1
			else
				prev_state="down"
				prev_cnt=0
			fi
		else
			prev_state="down"
			prev_cnt=0
		fi
	else
		if [ "$prev_state" = "down" ]; then
			prev_cnt=$((prev_cnt + 1))
			if [ "$prev_cnt" -lt "$RECOVER_NEED" ]; then
				healthy=0
			else
				prev_state="up"
				prev_cnt=0
			fi
		else
			prev_state="up"
			prev_cnt=0
		fi
	fi

	echo "$prev_state" >"$STATE_DIR/$iface.state"
	echo "$prev_cnt" >"$STATE_DIR/$iface.cnt"

	# 权重
	if [ "$healthy" = 1 ] && [ "$raw_ok" = 1 ] && [ "$mw" != "offline" ]; then
		w=$(awk -v b="$best" -v s="$score" -v lo="$RATIO_MIN" 'BEGIN{
			if(s<=0) s=9999;
			r=(b/s)*(b/s);
			if(r<lo) r=lo;
			if(r>1) r=1;
			printf "%d", r*100+0.5
		}')
		[ "$w" -lt 10 ] && w=10
	else
		w=0
	fi
	echo "$iface $dom_rtt $dom_loss $node_ms $score $mw $prev_state $w" >>"$TMP/w"
done

# ---------- 写 uci 权重并原地重建策略链 ----------
changed=0
for iface in $IFACES; do
	row=$(awk -v n="$iface" '$1==n {print}' "$TMP/w")
	set -- $row
	w=$8
	[ -n "$w" ] || w=0
	old=$(uci -q get "mwan3.${iface}_m1.weight" 2>/dev/null)
	[ -n "$old" ] || old=10
	diff=$((w - old))
	[ "$diff" -lt 0 ] && diff=$((-diff))
	if [ "$diff" -ge 8 ]; then
		uci -q set "mwan3.${iface}_m1.weight=$w"
		changed=1
	fi
done

if [ "$changed" = 1 ]; then
	uci -q commit mwan3
fi

# 策略链重建：只调用 mwan3 自己的策略生成函数，不 stop/start tracker
(
	. /lib/functions.sh
	. /lib/functions/network.sh
	. /lib/mwan3/common.sh
	. /lib/mwan3/mwan3.sh
	mwan3_init >/dev/null 2>&1
	config_load mwan3
	mwan3_set_policies_iptables >/dev/null 2>&1
) || log "重建 mwan3 策略链失败"

# ---------- 输出状态 ----------
now=$(date '+%F %T')
{
	printf '{"updated":"%s","nodeIp":"%s","policy":"balanced","ifaces":[' "$now" "${node_ip:-none}"
	first=1
	for iface in $IFACES; do
		row=$(awk -v n="$iface" '$1==n {print}' "$TMP/w")
		set -- $row
		[ $first -eq 1 ] || printf ','
		first=0
		printf '{"name":"%s","dev":"%s","src":"%s","domRttMs":%s,"lossPct":%s,"nodeConnectMs":%s,"score":%s,"mwan3":"%s","state":"%s","weight":%s}' \
			"$iface" "$(iface_dev "$iface")" "$(iface_src "$iface")" "$2" "$3" "$4" "$5" "$6" "$7" "$8"
	done
	printf ']}\n'
} >"$STATE"
cp -f "$STATE" "$OLD_STATE" 2>/dev/null

# 只在变化或每 10 分钟记一次日志
summary=$(awk '{printf "%s:%s(loss%s,w%s) ", $1, $4, $3, $8}' "$TMP/w")
lastsum=$(cat "$STATE_DIR/last.summary" 2>/dev/null)
lastat=$(cat "$STATE_DIR/last.at" 2>/dev/null)
nowsec=$(date +%s)
if [ "$summary" != "$lastsum" ] || [ -z "$lastat" ] || [ $((nowsec - lastat)) -ge 600 ]; then
	log "$summary"
	echo "$summary" >"$STATE_DIR/last.summary"
	echo "$nowsec" >"$STATE_DIR/last.at"
fi

cat "$STATE"
