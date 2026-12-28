#!/bin/sh
# Remove the privacy panel runtime. Keeps /etc/privacy-panel config, lists and
# backups by default; pass --purge to remove them too.

PATH=/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
PP_DIR=/etc/privacy-panel
PURGE=0
[ "${1:-}" = "--purge" ] && PURGE=1

[ "$(id -u)" = "0" ] || { echo "请使用 root 运行" >&2; exit 1; }

lan_if=$(awk -F= '$1 == "LAN_IF" { print $2; exit }' "$PP_DIR/config" 2>/dev/null)
[ -n "$lan_if" ] || lan_if=br-lan

if [ -x /etc/init.d/privacy-panel ]; then
	/etc/init.d/privacy-panel stop >/dev/null 2>&1 || true
	/etc/init.d/privacy-panel disable >/dev/null 2>&1 || true
fi

if uci -q get firewall.privacy_panel >/dev/null 2>&1; then
	uci -q delete firewall.privacy_panel
	uci -q commit firewall
fi

# Remove our iptables hooks/chains.
while iptables -t raw -D PREROUTING -i "$lan_if" -j PRIVACY_RAW 2>/dev/null; do :; done
iptables -t raw -F PRIVACY_RAW 2>/dev/null || true
iptables -t raw -X PRIVACY_RAW 2>/dev/null || true
while iptables -t nat -D PREROUTING -i "$lan_if" -j PRIVACY_DNS 2>/dev/null; do :; done
iptables -t nat -F PRIVACY_DNS 2>/dev/null || true
iptables -t nat -X PRIVACY_DNS 2>/dev/null || true

if [ -f /etc/dnsmasq.conf ]; then
	logfac_state="$PP_DIR/dnsmasq.logfacility.orig"
	if [ -f "$logfac_state" ]; then
		orig_line=$(head -n 1 "$logfac_state" 2>/dev/null)
		[ -n "$orig_line" ] || orig_line="__NONE__"
		awk -v desired="$orig_line" '
			BEGIN { done = 0 }
			/^log-facility=/ {
				if (desired != "__NONE__" && !done) { print desired; done = 1 }
				next
			}
			{ print }
			END { if (desired != "__NONE__" && !done) print desired }
		' /etc/dnsmasq.conf > /tmp/dnsmasq.conf.restore.$$ || true
		if [ -s /tmp/dnsmasq.conf.restore.$$ ]; then
			cat /tmp/dnsmasq.conf.restore.$$ > /etc/dnsmasq.conf
		fi
		rm -f /tmp/dnsmasq.conf.restore.$$
	fi
	tmp=$(mktemp /etc/dnsmasq.conf.XXXXXX) || tmp=/tmp/dnsmasq.conf.$$
	grep -vxF \
		-e "conf-dir=$PP_DIR/dnsmasq.d" \
		-e "# privacy-panel (managed): load persistent privacy block/log config" \
		/etc/dnsmasq.conf > "$tmp" || true
	cat "$tmp" > /etc/dnsmasq.conf
	rm -f "$tmp"
fi

rm -rf "$PP_DIR/dnsmasq.d"
rm -f "$PP_DIR/dnsmasq.logfacility.orig"
rm -rf /www/privacy
rm -f /www/cgi-bin/privacy
rm -rf /usr/lib/privacy-panel
rm -rf /usr/share/privacy-panel
rm -f /usr/lib/lua/luci/controller/privacy.lua /usr/lib/lua/luci/view/privacy.htm
rm -f /tmp/luci-indexcache /tmp/luci-indexcache.* 2>/dev/null
rm -f /etc/init.d/privacy-panel
rm -rf /tmp/privacy-panel /tmp/privacy-panel-dns.log*
rm -f /tmp/privacy-panel-apply.log /tmp/privacy-panel.lock /tmp/privacy-panel-firewall.lock

/etc/init.d/dnsmasq restart >/dev/null 2>&1 || true

if [ "$PURGE" = "1" ]; then
	rm -rf "$PP_DIR"
	echo "拦截控制面板已卸载，配置、清单和备份也已删除。"
else
	echo "拦截控制面板已卸载；/etc/privacy-panel 下的配置、清单和备份保留。"
	echo "如果需要彻底删除，请重新运行：$0 --purge"
fi
