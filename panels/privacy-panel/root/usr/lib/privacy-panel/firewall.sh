#!/bin/sh
# Apply the privacy-panel anti-bypass and IP fallback rules.
# Idempotent: used by both the panel API and the fw3 include hook.

PATH=/usr/sbin:/usr/bin:/sbin:/bin
. /usr/lib/privacy-panel/common.sh

IPT=iptables
IPT6=ip6tables
LAN_IF=$(cfg_get LAN_IF)
[ -n "$LAN_IF" ] || LAN_IF=br-lan
ad_profile=$(cfg_get AD_PROFILE)
case "$ad_profile" in daily|video) ;; *) ad_profile=daily ;; esac
privacy_ips=0
if is_enabled ENABLE_PRIVACY && is_enabled BLOCK_IPS; then privacy_ips=1; fi

exec 8>"$PP_FW_LOCK" 2>/dev/null || exit 1
flock -w 30 8 || { say "privacy-panel: firewall lock timeout"; exit 1; }

remove_chain() {
	table="$1"
	chain="$2"
	while $IPT -t "$table" -D PREROUTING -i "$LAN_IF" -j "$chain" 2>/dev/null; do :; done
	$IPT -t "$table" -F "$chain" 2>/dev/null
	$IPT -t "$table" -X "$chain" 2>/dev/null
}

remove_chain6() {
	command -v "$IPT6" >/dev/null 2>&1 || return 0
	while $IPT6 -t filter -D FORWARD -i "$LAN_IF" -j PRIVACY_RAW6 2>/dev/null; do :; done
	$IPT6 -t filter -F PRIVACY_RAW6 2>/dev/null
	$IPT6 -t filter -X PRIVACY_RAW6 2>/dev/null
}

remove_chain raw PRIVACY_RAW
remove_chain nat PRIVACY_DNS
remove_chain6

tmpd=$(mktemp -d /tmp/privacy-panel-fw.XXXXXX) || exit 1
trap 'rm -rf "$tmpd"' EXIT HUP INT TERM
ads_final="$tmpd/ads.ip"
adv_final="$tmpd/adv.ip"
: > "$ads_final"
: > "$adv_final"
if is_enabled ENABLE_ADS_AUTO; then
	if [ "$ad_profile" != "video" ] && [ -r "$PP_LISTS/ads-auto-ips.txt" ]; then
		cat "$PP_LISTS/ads-auto-ips.txt" >> "$ads_final"
	fi
	if [ -r "$PP_AD_RULES" ]; then
		jq -r --arg p "$ad_profile" '.[$p].ip_block[]?' "$PP_AD_RULES" >> "$ads_final" 2>/dev/null
	fi
	LC_ALL=C sort -u "$ads_final" > "$ads_final.sorted" && mv "$ads_final.sorted" "$ads_final"
	if [ -r "$PP_AD_RULES" ]; then
		jq -r --arg p "$ad_profile" '.[$p].ip_allow[]?' "$PP_AD_RULES" > "$tmpd/ads-allow" 2>/dev/null
		if [ -s "$tmpd/ads-allow" ]; then
			awk 'NR == FNR { a[$0] = 1; next } !($0 in a)' "$tmpd/ads-allow" "$ads_final" > "$ads_final.filtered"
			mv "$ads_final.filtered" "$ads_final"
		fi
	fi
fi
if [ "$ad_profile" != "video" ] && is_enabled ENABLE_ADV_AUTO; then
	[ -r "$PP_LISTS/adv-auto-ips.txt" ] && cat "$PP_LISTS/adv-auto-ips.txt" >> "$adv_final"
	LC_ALL=C sort -u "$adv_final" > "$adv_final.sorted" && mv "$adv_final.sorted" "$adv_final"
fi
ads_final6="$tmpd/ads.ip6"
adv_final6="$tmpd/adv.ip6"
: > "$ads_final6"
: > "$adv_final6"
if is_enabled ENABLE_ADS_AUTO; then
	if [ "$ad_profile" != "video" ] && [ -r "$PP_LISTS/ads-auto-ips6.txt" ]; then
		cat "$PP_LISTS/ads-auto-ips6.txt" >> "$ads_final6"
	fi
	if [ -r "$PP_AD_RULES" ]; then
		jq -r --arg p "$ad_profile" '.[$p].ip6_block[]?' "$PP_AD_RULES" >> "$ads_final6" 2>/dev/null
	fi
	LC_ALL=C sort -u "$ads_final6" > "$ads_final6.sorted" && mv "$ads_final6.sorted" "$ads_final6"
	if [ -r "$PP_AD_RULES" ]; then
		jq -r --arg p "$ad_profile" '.[$p].ip6_allow[]?' "$PP_AD_RULES" > "$tmpd/ads6-allow" 2>/dev/null
		if [ -s "$tmpd/ads6-allow" ]; then
			awk 'NR == FNR { a[$0] = 1; next } !($0 in a)' "$tmpd/ads6-allow" "$ads_final6" > "$ads_final6.filtered"
			mv "$ads_final6.filtered" "$ads_final6"
		fi
	fi
fi
if [ "$ad_profile" != "video" ] && is_enabled ENABLE_ADV_AUTO; then
	[ -r "$PP_LISTS/adv-auto-ips6.txt" ] && cat "$PP_LISTS/adv-auto-ips6.txt" >> "$adv_final6"
	LC_ALL=C sort -u "$adv_final6" > "$adv_final6.sorted" && mv "$adv_final6.sorted" "$adv_final6"
fi
ADS_IP=0
ADV_IP=0
ADS_IP6=0
ADV_IP6=0
[ -s "$ads_final" ] && ADS_IP=1
[ -s "$adv_final" ] && ADV_IP=1
[ -s "$ads_final6" ] && ADS_IP6=1
[ -s "$adv_final6" ] && ADV_IP6=1
if command -v ipset >/dev/null 2>&1; then
	ipset destroy privacy-ads4 2>/dev/null || true
	ipset destroy privacy-adv4 2>/dev/null || true
	ipset destroy privacy-ads6 2>/dev/null || true
	ipset destroy privacy-adv6 2>/dev/null || true
else
	[ "$ADS_IP" = 1 ] && logger -t privacy-panel "ipset unavailable; automatic IP lists skipped" 2>/dev/null
	ADS_IP=0
	ADV_IP=0
	ADS_IP6=0
	ADV_IP6=0
fi

if is_enabled BLOCK_DOT || [ "$privacy_ips" = 1 ] || [ "$ADS_IP" = 1 ] || [ "$ADV_IP" = 1 ]; then
	if ! $IPT -t raw -N PRIVACY_RAW 2>/dev/null; then
		# 并发 firewall reload 可能留下同名链；清空后复用，不要中断整次应用。
		$IPT -t raw -F PRIVACY_RAW 2>/dev/null || { logger -t privacy-panel "failed to create raw chain" 2>/dev/null; exit 1; }
	fi
	add_raw() {
		$IPT -t raw -A PRIVACY_RAW "$@" || exit 1
	}
	build_auto_ipset() {
		set="$1"
		file="$2"
		ipset -exist create "$set" hash:net family inet maxelem 131072 2>/dev/null || return 1
		ipset flush "$set" 2>/dev/null || return 1
		while IFS= read -r ip; do
			[ -n "$ip" ] || continue
			is_public_ipv4 "$ip" || continue
			ipset -exist add "$set" "$ip" 2>/dev/null || true
		done < "$file"
		return 0
	}
	if [ "$ADS_IP" = 1 ]; then
		build_auto_ipset privacy-ads4 "$ads_final" || ADS_IP=0
	fi
	if [ "$ADV_IP" = 1 ]; then
		build_auto_ipset privacy-adv4 "$adv_final" || ADV_IP=0
	fi
	if [ -s "$PP_DIR/macs.txt" ]; then
		while IFS= read -r mac; do
			[ -n "$mac" ] || continue
			valid_mac "$mac" || continue
			if is_enabled BLOCK_DOT; then
				add_raw -m mac --mac-source "$mac" -p tcp --dport 853 -j DROP
				add_raw -m mac --mac-source "$mac" -p udp --dport 853 -j DROP
			fi
			if [ "$privacy_ips" = 1 ] && [ -r "$PP_DIR/iplist.txt" ]; then
				while IFS= read -r ip; do
					[ -n "$ip" ] || continue
					is_public_ipv4 "$ip" || continue
					add_raw -m mac --mac-source "$mac" -d "$ip" -j DROP
				done < "$PP_DIR/iplist.txt"
			fi
		done < "$PP_DIR/macs.txt"
	else
		if is_enabled BLOCK_DOT; then
			add_raw -p tcp --dport 853 -j DROP
			add_raw -p udp --dport 853 -j DROP
		fi
		if [ "$privacy_ips" = 1 ] && [ -r "$PP_DIR/iplist.txt" ]; then
			while IFS= read -r ip; do
				[ -n "$ip" ] || continue
				is_public_ipv4 "$ip" || continue
				add_raw -d "$ip" -j DROP
			done < "$PP_DIR/iplist.txt"
		fi
	fi
	if [ "$ADS_IP" = 1 ]; then
		if [ -s "$PP_DIR/macs.txt" ]; then
			while IFS= read -r mac; do
				[ -n "$mac" ] || continue
				valid_mac "$mac" || continue
				add_raw -m mac --mac-source "$mac" -m set --match-set privacy-ads4 dst -j DROP
			done < "$PP_DIR/macs.txt"
		else
			add_raw -m set --match-set privacy-ads4 dst -j DROP
		fi
	fi
	if [ "$ADV_IP" = 1 ]; then
		if [ -s "$PP_DIR/macs.txt" ]; then
			while IFS= read -r mac; do
				[ -n "$mac" ] || continue
				valid_mac "$mac" || continue
				add_raw -m mac --mac-source "$mac" -m set --match-set privacy-adv4 dst -j DROP
			done < "$PP_DIR/macs.txt"
		else
			add_raw -m set --match-set privacy-adv4 dst -j DROP
		fi
	fi
	# 先清掉可能由并发 reload 留下的重复跳转，再只挂一条。
	while $IPT -t raw -D PREROUTING -i "$LAN_IF" -j PRIVACY_RAW 2>/dev/null; do :; done
	$IPT -t raw -I PREROUTING 1 -i "$LAN_IF" -j PRIVACY_RAW || exit 1
fi

is_public_ipv6_quick() {
	ip="$1"
	case "$ip" in
		[23]*) ;;
		*) return 1 ;;
	esac
	case "$ip" in
		*:::*|*[!0-9a-fA-F:]*) return 1 ;;
	esac
	case "$ip" in
		2001:0db8:*|2001:db8:*) return 1 ;;
	esac
	return 0
}

if command -v "$IPT6" >/dev/null 2>&1 && { is_enabled BLOCK_DOT || [ "$ADS_IP6" = 1 ] || [ "$ADV_IP6" = 1 ]; }; then
	if ! $IPT6 -t filter -N PRIVACY_RAW6 2>/dev/null; then
		$IPT6 -t filter -F PRIVACY_RAW6 2>/dev/null || { logger -t privacy-panel "failed to create ipv6 filter chain" 2>/dev/null; exit 1; }
	fi
	add_raw6() {
		$IPT6 -t filter -A PRIVACY_RAW6 "$@" || exit 1
	}
	build_auto_ipset6() {
		set="$1"
		file="$2"
		command -v ipset >/dev/null 2>&1 || return 1
		ipset -exist create "$set" hash:net family inet6 maxelem 131072 2>/dev/null || return 1
		ipset flush "$set" 2>/dev/null || return 1
		while IFS= read -r ip; do
			[ -n "$ip" ] || continue
			is_public_ipv6_quick "$ip" || continue
			ipset -exist add "$set" "$ip" 2>/dev/null || true
		done < "$file"
		return 0
	}
	if [ "$ADS_IP6" = 1 ]; then
		build_auto_ipset6 privacy-ads6 "$ads_final6" || ADS_IP6=0
	fi
	if [ "$ADV_IP6" = 1 ]; then
		build_auto_ipset6 privacy-adv6 "$adv_final6" || ADV_IP6=0
	fi
	if [ -s "$PP_DIR/macs.txt" ]; then
		while IFS= read -r mac; do
			[ -n "$mac" ] || continue
			valid_mac "$mac" || continue
			if is_enabled BLOCK_DOT; then
				add_raw6 -m mac --mac-source "$mac" -p tcp --dport 853 -j DROP
				add_raw6 -m mac --mac-source "$mac" -p udp --dport 853 -j DROP
			fi
			[ "$ADS_IP6" = 1 ] && add_raw6 -m mac --mac-source "$mac" -m set --match-set privacy-ads6 dst -j DROP
			[ "$ADV_IP6" = 1 ] && add_raw6 -m mac --mac-source "$mac" -m set --match-set privacy-adv6 dst -j DROP
		done < "$PP_DIR/macs.txt"
	else
		if is_enabled BLOCK_DOT; then
			add_raw6 -p tcp --dport 853 -j DROP
			add_raw6 -p udp --dport 853 -j DROP
		fi
		[ "$ADS_IP6" = 1 ] && add_raw6 -m set --match-set privacy-ads6 dst -j DROP
		[ "$ADV_IP6" = 1 ] && add_raw6 -m set --match-set privacy-adv6 dst -j DROP
	fi
	while $IPT6 -t filter -D FORWARD -i "$LAN_IF" -j PRIVACY_RAW6 2>/dev/null; do :; done
	$IPT6 -t filter -I FORWARD 1 -i "$LAN_IF" -j PRIVACY_RAW6 || exit 1
fi

if is_enabled DNS_HIJACK; then
	if ! $IPT -t nat -N PRIVACY_DNS 2>/dev/null; then
		# 并发 firewall reload 可能留下同名链；清空后复用，不要中断整次应用。
		$IPT -t nat -F PRIVACY_DNS 2>/dev/null || { logger -t privacy-panel "failed to create nat chain" 2>/dev/null; exit 1; }
	fi
	if [ -s "$PP_DIR/macs.txt" ]; then
		while IFS= read -r mac; do
			[ -n "$mac" ] || continue
			valid_mac "$mac" || continue
			$IPT -t nat -A PRIVACY_DNS -m mac --mac-source "$mac" -p udp --dport 53 -j REDIRECT --to-ports 53 || exit 1
			$IPT -t nat -A PRIVACY_DNS -m mac --mac-source "$mac" -p tcp --dport 53 -j REDIRECT --to-ports 53 || exit 1
		done < "$PP_DIR/macs.txt"
	else
		$IPT -t nat -A PRIVACY_DNS -p udp --dport 53 -j REDIRECT --to-ports 53 || exit 1
		$IPT -t nat -A PRIVACY_DNS -p tcp --dport 53 -j REDIRECT --to-ports 53 || exit 1
	fi
	video_dns_pos=0
	if $IPT -t nat -L PRIVACY_VIDEO_DNS >/dev/null 2>&1; then
		while $IPT -t nat -D PREROUTING -i "$LAN_IF" -j PRIVACY_VIDEO_DNS 2>/dev/null; do :; done
		$IPT -t nat -I PREROUTING 1 -i "$LAN_IF" -j PRIVACY_VIDEO_DNS || exit 1
		video_dns_pos=1
	fi
	while $IPT -t nat -D PREROUTING -i "$LAN_IF" -j PRIVACY_DNS 2>/dev/null; do :; done
	$IPT -t nat -I PREROUTING $((video_dns_pos + 1)) -i "$LAN_IF" -j PRIVACY_DNS || exit 1
fi

logger -t privacy-panel "firewall applied: hijack=$(cfg_get DNS_HIJACK) dot=$(cfg_get BLOCK_DOT) privacy=$(cfg_get ENABLE_PRIVACY) ip=$(cfg_get BLOCK_IPS) autoip=${ADS_IP}/${ADV_IP} autoip6=${ADS_IP6}/${ADV_IP6} macs=$(wc -l < "$PP_DIR/macs.txt" 2>/dev/null | tr -d ' ')" 2>/dev/null
exit 0
