#!/bin/sh
# =============================================================
# ob-dns-failopen.sh  ——  开机 DNS 保险丝（S18，早于 dnsmasq 的 S19）
#
# 为什么需要：
#   openbox 接管 dnsmasq 后是 noresolv=1 + server=127.0.0.1#7853，
#   这份设置写在 /etc/config/dhcp 里，重启后依然生效。
#   开机顺序是 dnsmasq(S19) 远早于 openbox(S99)，这中间 7853 没人监听；
#   若内核最终没起来，整个局域网连域名都解析不了 —— 表现就是
#   “路由器一重启，电脑/平板/手机全部上不了网，只能禁用 openbox”。
#
# 做法：
#   dnsmasq 启动前，只要 7853 还没在监听，就把上游还原成 WAN 的 DNS。
#   等内核真正就绪后，再由 ob-boot-guard.sh 重新接管。
#   这样任何情况下“开机即可以上网”，代理只是附加能力。
# =============================================================

LOG=/var/log/ob-boot.log
log() {
	echo "[$(date '+%F %T')] [dns-failopen] $*" >> "$LOG"
	logger -t ob-dns "$*" 2>/dev/null
}

[ -x /sbin/uci ] || exit 0
uci -q get dhcp.@dnsmasq[0] >/dev/null 2>&1 || exit 0

# 内核端口已经在监听（比如只是重启了 dnsmasq），不动
netstat -tln 2>/dev/null | grep -q ':7853 ' && exit 0

CHANGED=0
HAVE_NORESOLV="$(uci -q get dhcp.@dnsmasq[0].noresolv)"

# 删掉指向内核的上游
for s in $(uci -q get dhcp.@dnsmasq[0].server); do
	case "$s" in
		127.0.0.1#7853*)
			uci -q del_list dhcp.@dnsmasq[0].server="$s" && CHANGED=1
			;;
	esac
done

# noresolv=1 时 dnsmasq 不会读 resolvfile，没有上游就是“全 LAN 无解析”
if [ "$HAVE_NORESOLV" = "1" ]; then
	uci -q set dhcp.@dnsmasq[0].noresolv='0' && CHANGED=1
fi

if [ "$CHANGED" = "1" ]; then
	uci -q commit dhcp
	log "内核未就绪：dnsmasq 已回退到 WAN 上游（不再指向 127.0.0.1#7853）"
fi
exit 0
