#!/bin/sh
# Detect video playback per client MAC and redirect only that client's
# router-DNS queries to the second, cautious video dnsmasq on port 5300.
#
# This is deliberately a heuristic: DNS/iptables cannot see an app page region
# or HTTPS URL.  A strong video/CDN query makes the client use the video-safe
# DNS view for AD_AUTO_VIDEO_TTL seconds after its last detected video query.

PATH=/usr/sbin:/usr/bin:/sbin:/bin
. /usr/lib/privacy-panel/common.sh

LAN_IF=$(cfg_get LAN_IF)
[ -n "$LAN_IF" ] || LAN_IF=br-lan
LOG=/tmp/privacy-panel/video-detect.log
LAN_IP=$(lan_ipv4 "$LAN_IF")
CHAIN=PRIVACY_VIDEO_DNS
IPT=iptables

log() { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >> "$LOG" 2>/dev/null; }
cleanup_redirect() {
	while $IPT -t nat -D PREROUTING -i "$LAN_IF" -j "$CHAIN" 2>/dev/null; do :; done
	if $IPT -t nat -L "$CHAIN" >/dev/null 2>&1; then
		$IPT -t nat -F "$CHAIN" 2>/dev/null
		$IPT -t nat -X "$CHAIN" 2>/dev/null
	fi
}
video_dns_ready() {
	grep -q ':14B4 ' /proc/net/udp /proc/net/tcp 2>/dev/null
}
ensure_state_file() {
	[ -f "$PP_VIDEO_STATE" ] || : > "$PP_VIDEO_STATE"
	[ -f "$PP_VIDEO_OFFSET" ] || wc -c < "$PP_LOG" 2>/dev/null | tr -d ' ' > "$PP_VIDEO_OFFSET"
}
mkdir -p /tmp/privacy-panel 2>/dev/null
log "auto-video detector started (enabled=$(cfg_get AD_AUTO_VIDEO), ttl=$(cfg_get AD_AUTO_VIDEO_TTL), lan=$LAN_IP)"
ensure_state_file
last_sig=""

while true; do
	if ! is_enabled AD_AUTO_VIDEO || [ -z "$LAN_IP" ] || ! video_dns_ready; then
		cleanup_redirect
		: > "$PP_VIDEO_STATE"
		last_sig=""
		# Advance past stale log lines while the feature is unavailable.
		if [ -f "$PP_LOG" ]; then
			wc -c < "$PP_LOG" 2>/dev/null | tr -d ' ' > "$PP_VIDEO_OFFSET"
		else
			: > "$PP_VIDEO_OFFSET"
		fi
		sleep 5
		continue
	fi

	[ -f "$PP_LOG" ] || { : > "$PP_VIDEO_OFFSET"; sleep 2; continue; }
	ensure_state_file
	size=$(wc -c < "$PP_LOG" 2>/dev/null | tr -d ' ')
	case "$size" in ''|*[!0-9]*) size=0 ;; esac
	offset=$(cat "$PP_VIDEO_OFFSET" 2>/dev/null | tr -d ' ')
	case "$offset" in ''|*[!0-9]*) offset="$size" ;; esac
	if [ "$size" -lt "$offset" ]; then offset="$size"; fi

	ttl=$(cfg_get AD_AUTO_VIDEO_TTL)
	case "$ttl" in ''|*[!0-9]*) ttl=900 ;; esac
	[ "$ttl" -ge 60 ] || ttl=60
	[ "$ttl" -le 86400 ] || ttl=86400
	now=$(date +%s)

	if [ "$size" -gt "$offset" ]; then
		chunk=/tmp/privacy-panel/video-chunk.$$
		ip2mac=/tmp/privacy-panel/video-ip2mac.$$
		updates=/tmp/privacy-panel/video-updates.$$
		: > "$updates"
		tail -c +$((offset + 1)) "$PP_LOG" > "$chunk" 2>/dev/null
		printf '%s\n' "$size" > "$PP_VIDEO_OFFSET"

		{
			[ -r /tmp/dhcp.leases ] && awk '{print $3, tolower($2)}' /tmp/dhcp.leases 2>/dev/null
			[ -r /proc/net/arp ] && awk '$3 == "0x2" {print $1, tolower($4)}' /proc/net/arp 2>/dev/null
		} > "$ip2mac"

		if [ -s "$chunk" ] && [ -s "$PP_VIDEO_TRIGGER" ]; then
			sed -n 's/.*query\[[^]]*\] \([^ ]*\) from \([0-9][0-9.]*\).*/\1 \2/p' "$chunk" 2>/dev/null |
			awk 'NR == FNR { if ($0 !~ /^#/ && $0 != "") t[tolower($0)] = 1; next }
				{
					ip = $2
					d = tolower($1)
					for (x in t) {
						if (d == x || (length(d) > length(x) && substr(d, length(d) - length(x)) == "." x)) {
							print ip, d
							break
						}
					}
				}' "$PP_VIDEO_TRIGGER" - |
			while read -r ip dom; do
				[ -n "$ip" ] || continue
				mac=$(awk -v ip="$ip" '$1 == ip {print $2; exit}' "$ip2mac" 2>/dev/null)
				[ -n "$mac" ] || continue
				valid_mac "$mac" || continue
				[ "$mac" = "00:00:00:00:00:00" ] && continue
				printf '%s %s\n' "$mac" $((now + ttl)) >> "$updates"
			done
		fi
		if [ -s "$updates" ]; then
			awk -v now="$now" '
				{ if ($2 + 0 > now) { if ($2 + 0 > e[$1]) e[$1] = $2 + 0 } }
				END { for (m in e) if (e[m] > now) print m, e[m] }
			' "$PP_VIDEO_STATE" "$updates" |
				LC_ALL=C sort > "$PP_VIDEO_STATE.new"
			mv "$PP_VIDEO_STATE.new" "$PP_VIDEO_STATE" 2>/dev/null
		else
			awk -v now="$now" '$2 + 0 > now { if ($2 + 0 > e[$1]) e[$1] = $2 + 0 } END { for (m in e) if (e[m] > now) print m, e[m] }' \
				"$PP_VIDEO_STATE" | LC_ALL=C sort > "$PP_VIDEO_STATE.new"
			mv "$PP_VIDEO_STATE.new" "$PP_VIDEO_STATE" 2>/dev/null
		fi
		rm -f "$chunk" "$ip2mac" "$updates" 2>/dev/null
	else
		# Expire entries even when no new query lines arrived.
		awk -v now="$now" '$2 + 0 > now { if ($2 + 0 > e[$1]) e[$1] = $2 + 0 } END { for (m in e) if (e[m] > now) print m, e[m] }' \
			"$PP_VIDEO_STATE" | LC_ALL=C sort > "$PP_VIDEO_STATE.new"
		mv "$PP_VIDEO_STATE.new" "$PP_VIDEO_STATE" 2>/dev/null
	fi

	sig=$(awk '{print $1}' "$PP_VIDEO_STATE" 2>/dev/null | LC_ALL=C sort | tr '\n' ' ')
	if [ -n "$sig" ]; then
		if ! $IPT -t nat -L "$CHAIN" >/dev/null 2>&1; then
			$IPT -t nat -N "$CHAIN" 2>/dev/null
			last_sig=""
		fi
		if [ "$sig" != "$last_sig" ]; then
			$IPT -t nat -F "$CHAIN" 2>/dev/null
			for mac in $sig; do
				$IPT -t nat -A "$CHAIN" -m mac --mac-source "$mac" -d "$LAN_IP" -p udp --dport 53 -j REDIRECT --to-ports "$PP_VIDEO_PORT" 2>/dev/null
				$IPT -t nat -A "$CHAIN" -m mac --mac-source "$mac" -d "$LAN_IP" -p tcp --dport 53 -j REDIRECT --to-ports "$PP_VIDEO_PORT" 2>/dev/null
			done
			last_sig="$sig"
		fi
		while $IPT -t nat -D PREROUTING -i "$LAN_IF" -j "$CHAIN" 2>/dev/null; do :; done
		$IPT -t nat -I PREROUTING 1 -i "$LAN_IF" -j "$CHAIN" 2>/dev/null
	else
		cleanup_redirect
		last_sig=""
	fi
	sleep 5
done
