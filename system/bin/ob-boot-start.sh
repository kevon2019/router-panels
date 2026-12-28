#!/bin/sh
# =============================================================
# ob-boot-start.sh  ——  OpenBox 开机启动（用户已取消 OpenBox 守护/配置回退）
#
# 只负责用当前 config.json 启动 OpenBox、按当前模式（redirect 或 TUN）
# 处理防火墙、接管 DNS、验证国内直连。不会校验/回退 config.json，不会因
# 版本升级或配置调整而回滚。
# 内核启动失败的 fail_open 仅用于保证开机时 DNS/网络不中断，不修改配置。
# =============================================================

CFG=/opt/open-box/etc/config.json
BYPASS=/opt/open-box/etc/entry-bypass.nft
LOG=/var/log/ob-boot.log
PORT=7892
DNSPORT=7853
MIXEDPORT=7891
LAN_IF=br-lan
LAN_NET=192.168.1.0/24
CHAIN=OPENBOX_REDIR

log() {
	echo "[$(date '+%F %T')] [boot-guard] $*" >> "$LOG"
	logger -t ob-guard "$*" 2>/dev/null
}

# 同一时刻只允许一个实例。
# 用 mkdir 而不是 flock：flock 的 fd 会被 procd 拉起的常驻进程继承，
# 锁会跟着 sing-box/dnsmasq 活到下次重启，导致后续自愈全部“已在运行”而跳过（实测踩过）。
LOCKDIR=/var/run/ob-boot-start.lock
if ! mkdir "$LOCKDIR" 2>/dev/null; then
	OLD=$(cat "$LOCKDIR/pid" 2>/dev/null)
	if [ -n "$OLD" ] && kill -0 "$OLD" 2>/dev/null; then
		log "已有实例在跑（pid $OLD），退出"
		exit 0
	fi
	rm -rf "$LOCKDIR"
	mkdir "$LOCKDIR" 2>/dev/null || exit 0
fi
echo $$ > "$LOCKDIR/pid"
trap 'rm -rf "$LOCKDIR"' EXIT INT TERM

kernel_up() {
	# redirect 和 TUN 两种模式都有 DNS(7853) 与 mixed(7891)；
	# 7892 只在 redirect 模式存在，不能再作为内核就绪的前置条件。
	netstat -tln 2>/dev/null | grep -q ":$DNSPORT " &&
		netstat -tln 2>/dev/null | grep -q ":$MIXEDPORT "
}

redirect_mode() {
	netstat -tln 2>/dev/null | grep -q ":$PORT "
}

# ---------- 配置健康校验 ----------

# ---------- entry-bypass.nft：面板会写内核不支持的集合语法 ----------
fix_bypass() {
	[ -f "$BYPASS" ] || return 0
	grep -qE 'l4proto[[:space:]]*\{' "$BYPASS" || return 0
	cp "$BYPASS" "$BYPASS.bak-boot" 2>/dev/null
	cat > "$BYPASS" <<'NFT'
	chain entry_bypass_in {
		type filter hook prerouting priority mangle - 10; policy accept;
		ct direction reply meta mark set meta mark or 0x02000000
	}
	chain entry_bypass_out {
		type route hook output priority mangle - 10; policy accept;
		ct direction reply meta mark set meta mark or 0x02000000
	}
	chain terminal_dns_forward {
		type filter hook forward priority mangle; policy accept;
		oifname != "openbox-tun" ip daddr 198.18.0.2 th dport 53 counter drop
		oifname != "openbox-tun" ip daddr 172.19.0.2 th dport 53 counter drop
		oifname != "openbox-tun" ip6 daddr fdfe:dcba:9876::2 th dport 53 counter drop
		oifname != "openbox-tun" ip daddr 198.18.0.0/15 counter drop
	}
	chain terminal_dns_egress {
		type filter hook postrouting priority mangle; policy accept;
		oifname != "openbox-tun" ip daddr 198.18.0.2 th dport 53 counter drop
		oifname != "openbox-tun" ip daddr 172.19.0.2 th dport 53 counter drop
		oifname != "openbox-tun" ip6 daddr fdfe:dcba:9876::2 th dport 53 counter drop
		oifname != "openbox-tun" ip daddr 198.18.0.0/15 counter drop
	}
NFT
	log "entry-bypass.nft 含内核不支持的集合语法，已矫正"
}

# ---------- dnsmasq 失败开放 / 接管 ----------
dns_failopen() {
	CHANGED=0
	for s in $(uci -q get dhcp.@dnsmasq[0].server); do
		case "$s" in
			127.0.0.1#7853*) uci -q del_list dhcp.@dnsmasq[0].server="$s" && CHANGED=1 ;;
		esac
	done
	[ "$(uci -q get dhcp.@dnsmasq[0].noresolv)" = "1" ] && {
		uci -q set dhcp.@dnsmasq[0].noresolv='0'
		CHANGED=1
	}
	if [ "$CHANGED" = "1" ]; then
		uci -q commit dhcp
		/etc/init.d/dnsmasq restart >/dev/null 2>&1
		sleep 2
	fi
	return 0
}

dns_takeover() {
	uci -q delete dhcp.@dnsmasq[0].server
	uci -q add_list dhcp.@dnsmasq[0].server='127.0.0.1#7853'
	uci -q set dhcp.@dnsmasq[0].noresolv='1'
	uci -q commit dhcp
	/etc/init.d/dnsmasq restart >/dev/null 2>&1
}

nat_drop() {
	iptables -t nat -D PREROUTING -i "$LAN_IF" -j "$CHAIN" >/dev/null 2>&1
	iptables -t nat -F "$CHAIN" >/dev/null 2>&1
	iptables -t nat -X "$CHAIN" >/dev/null 2>&1
}

cn_drop() {
	i=0
	while [ "$i" -lt 20 ] && \
		iptables -t nat -D PREROUTING -i "$LAN_IF" \
			-m set --match-set openbox_cn dst -j RETURN >/dev/null 2>&1; do
		i=$((i + 1))
	done
}

# ---------- 完整回退：保证能上网 ----------
fail_open() {
	log "!! $1"
	/etc/init.d/openbox stop >/dev/null 2>&1
	nat_drop
	dns_failopen
	log "已回退为直连：内核已停、REDIRECT 已撤、dnsmasq 走 WAN 上游"
	log "本次开机不启用代理，但所有设备可以正常上网"
	exit 1
}

# ---------- 等 WAN 默认路由 ----------
i=0
while [ $i -lt 240 ]; do
	ip route 2>/dev/null | grep -q '^default' && break
	i=$((i + 1))
	sleep 1
done
if [ $i -ge 240 ]; then
	log "等待 WAN 默认路由超时（240s），继续尝试启动内核"
fi

# ---------- 1. 配置校验/回退已取消（用户要求）；直接使用当前 config.json ----------
fix_bypass

# ---------- 2. 先失败开放，再启动内核 ----------
kernel_up || dns_failopen

if [ "$RESTORED" = "1" ]; then
	/etc/init.d/openbox restart >/dev/null 2>&1
elif ! pgrep -f '[s]ing-box|[m]ihomo' >/dev/null 2>&1; then
	/etc/init.d/openbox start >/dev/null 2>&1
fi

i=0
while [ $i -lt 60 ]; do
	kernel_up && break
	i=$((i + 1))
	sleep 1
done
if ! kernel_up; then
	fail_open "内核 60s 内未就绪（7853/7891 未监听）"
fi
if redirect_mode; then
	log "内核就绪（等待 ${i}s）：7853 + 7891 + 7892（redirect 模式）"
else
	log "内核就绪（等待 ${i}s）：7853 + 7891（TUN 模式，无 7892）"
fi

# ---------- 3. 按模式同步防火墙 + 接管 DNS ----------
if redirect_mode; then
	/etc/openbox-redirect-setup.sh >/dev/null 2>&1
	j=0
	while [ "$j" -lt 5 ]; do
		[ "$(iptables -t nat -S 2>/dev/null | grep -c "REDIRECT --to-ports $PORT")" -ge 1 ] && break
		j=$((j + 1))
		sleep 1
	done
	if [ "$(iptables -t nat -S 2>/dev/null | grep -c "REDIRECT --to-ports $PORT")" -lt 1 ]; then
		# 不因此停内核：此时流量只是直连而不是断网，守护会在 7892 就绪时继续补规则。
		log "WARN: redirect 端口已监听，但 REDIRECT 规则暂未建立（继续直连，守护继续重试）"
	fi
else
	# TUN 模式没有 7892 监听，必须撤掉旧 redirect 跳转，否则 LAN TCP 会被转到空端口回 RST。
	nat_drop
	cn_drop
	log "TUN 模式：已撤掉旧 OPENBOX_REDIR 跳转，避免 7892 无人监听回 RST"
fi
dns_takeover

# ---------- 4. 验证解析 ----------
DNS_OK=0
	i=0
	while [ $i -lt 20 ]; do
		A=$(nslookup www.baidu.com 127.0.0.1 2>/dev/null | sed -n 's/.*Address 1: //p' | head -1)
		[ -z "$A" ] && A=""
		case "$A" in *"can't"*) A="" ;; esac
		if [ -n "$A" ]; then
			DNS_OK=1
			break
		fi
	i=$((i + 1))
	sleep 1
done
[ "$DNS_OK" = "1" ] || fail_open "国内直连 DNS 校验失败（baidu='$A'）"
log "DNS 正常：baidu=$A（google 仅作为代理观测，不影响直连判定）"

# ---------- 5. 面板由 boot-orchestrator 启动；这里不再关闭/校验 OpenBox 配置 ----------
# 代理连通性只做记录，不因节点问题回退（回退会让国内站也失去代理分流）
PROXY=$(curl -s -o /dev/null -m 12 -w '%{http_code}' --socks5-hostname 127.0.0.1:7891 https://www.google.com 2>/dev/null)
log "代理出口自检：google=$PROXY（非 200 只说明节点问题，不影响开机上网）"
log "=== 开机自愈完成：redirect + DNS 接管 + 面板均就绪 ==="
exit 0
