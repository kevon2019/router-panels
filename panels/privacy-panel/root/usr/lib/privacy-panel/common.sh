#!/bin/sh
# Shared helpers for the privacy panel.

PP_DIR="${PP_DIR:-/etc/privacy-panel}"
PP_LISTS="$PP_DIR/lists"
PP_DNSMASQ_DIR="$PP_DIR/dnsmasq.d"
PP_DNSMASQ_CONF=/etc/dnsmasq.conf
PP_LOG=/tmp/privacy-panel-dns.log
PP_LOCK="${PP_LOCK:-/tmp/privacy-panel.lock}"
PP_FW_LOCK="${PP_FW_LOCK:-/tmp/privacy-panel-firewall.lock}"
PP_DOH=/usr/share/privacy-panel/doh.txt
PP_AUTO_DIR="$PP_LISTS/auto"
PP_ADS_SOURCES=/usr/share/privacy-panel/auto-sources-ads.txt
PP_ADV_SOURCES="$PP_DIR/auto-sources.txt"
PP_AUTO_CATALOG="$PP_DIR/auto-catalog.json"
PP_AUTO_CANDIDATES=/usr/share/privacy-panel/auto-catalog-candidates.json
PP_AUTO_GROUPS="$PP_DIR/auto-groups.json"
PP_AUTO_GROUPS_DEFAULT=/usr/share/privacy-panel/auto-groups.default.json
PP_AD_RULES="$PP_DIR/ad-rules.json"
PP_AD_RULES_DEFAULT=/usr/share/privacy-panel/ad-rules.default.json
PP_AI_DIR="$PP_DIR/ai"
PP_AI_STATE="$PP_AI_DIR/state.json"
PP_AI_RULES="$PP_AI_DIR/rules.json"
PP_AI_ADS="$PP_AI_DIR/ads.txt"
PP_AI_CUSTOM="$PP_AI_DIR/custom.txt"
PP_AI_ADV="$PP_AI_DIR/adv.txt"
PP_AI_REPORTS="$PP_AI_DIR/reports"
PP_AI_LOCK=/tmp/privacy-panel-ai.lock
PP_AI_NEXT_QUARTERLY="$PP_AI_DIR/quarterly.next"
PP_AI_NEXT_SEMIANNUAL="$PP_AI_DIR/semiannual.next"
PP_VIDEO_ALLOW=/usr/share/privacy-panel/video-safe-domains.txt
PP_VIDEO_TRIGGER=/usr/share/privacy-panel/video-trigger-domains.txt
PP_VIDEO_DNSMASQ_CONF="$PP_DIR/video-dnsmasq.conf"
PP_VIDEO_DNSMASQ_DIR="$PP_DIR/dnsmasq-video.d"
PP_VIDEO_STATE=/tmp/privacy-panel/video-devices
PP_VIDEO_OFFSET=/tmp/privacy-panel/video-detect.offset
PP_VIDEO_PORT=5300
PP_SESSIONS=/tmp/privacy-panel/sessions
PP_PASSWD="$PP_DIR/passwd"
PP_LOGFAC_STATE="$PP_DIR/dnsmasq.logfacility.orig"

cfg_get() {
	[ -r "$PP_DIR/config" ] || return 1
	awk -F= -v key="$1" '$1 == key { sub(/^[^=]*=/, ""); print; exit }' "$PP_DIR/config"
}

cfg_set() {
	key="$1"
	val="$2"
	tmp="$PP_DIR/.config.$$"
	[ -r "$PP_DIR/config" ] || : > "$PP_DIR/config"
	awk -F= -v k="$key" -v v="$val" '
		BEGIN { done = 0 }
		$1 == k { print k "=" v; done = 1; next }
		{ print }
		END { if (!done) print k "=" v }
	' "$PP_DIR/config" > "$tmp" || { rm -f "$tmp"; return 1; }
	mv "$tmp" "$PP_DIR/config" || { rm -f "$tmp"; return 1; }
	chmod 600 "$PP_DIR/config" 2>/dev/null
	return 0
}

is_enabled() {
	[ "$(cfg_get "$1")" = "1" ]
}

valid_domain() {
	d="$1"
	[ -n "$d" ] || return 1
	[ "${#d}" -le 253 ] || return 1
	case "$d" in
		*[!a-z0-9.-]*|.*|*.|*..*) return 1 ;;
	esac
	printf '%s\n' "$d" | grep -Eq '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'
}

valid_source_url() {
	u="$1"
	case "$u" in
		https://*) ;;
		*) return 1 ;;
	esac
	[ "${#u}" -le 2048 ] || return 1
	printf '%s' "$u" | grep -q '[[:space:]]' && return 1
	rest=${u#https://}
	host=${rest%%/*}
	host=${host%%:*}
	host=$(printf '%s' "$host" | tr 'A-Z' 'a-z')
	valid_domain "$host" || return 1
	case "$host" in
		localhost|*.local|*.lan|*.internal|*.localhost) return 1 ;;
	esac
	return 0
}

valid_mac() {
	printf '%s\n' "$1" | grep -Eiq '^([0-9a-f]{2}:){5}[0-9a-f]{2}$'
}

valid_ipv4() {
	printf '%s\n' "$1" | awk -F. '
		NF != 4 { exit 1 }
		{
			for (i = 1; i <= 4; i++) {
				if ($i !~ /^[0-9]+$/ || length($i) > 3 || $i + 0 > 255) exit 1
			}
			exit 0
		}'
}

is_public_ipv4() {
	printf '%s\n' "$1" | awk -F. '
		NF != 4 { exit 1 }
		{
			for (i = 1; i <= 4; i++) {
				if ($i !~ /^[0-9]+$/ || length($i) > 3 || $i + 0 > 255) exit 1
			}
			a = $1 + 0; b = $2 + 0; c = $3 + 0
			if (a == 0 || a == 10 || a == 127 || a >= 224) exit 1
			if (a == 169 && b == 254) exit 1
			if (a == 172 && b >= 16 && b <= 31) exit 1
			if (a == 192 && b == 168) exit 1
			if (a == 100 && b >= 64 && b <= 127) exit 1
			if (a == 198 && (b == 18 || b == 19)) exit 1
			if (a == 192 && b == 0 && c == 2) exit 1
			if (a == 198 && b == 51 && c == 100) exit 1
			if (a == 203 && b == 0 && c == 113) exit 1
			exit 0
		}'
}

lan_ipv4() {
	ip -4 addr show dev "${1:-${LAN_IF:-br-lan}}" 2>/dev/null |
		awk 'NR == 1 { next } /inet / { sub(/\/.*/, "", $2); print $2; exit }'
}

main_dnsmasq_running() {
	ps w 2>/dev/null | grep -F '/usr/sbin/dnsmasq -C /var/etc/dnsmasq.conf' | grep -vq grep
}

is_ipv6_rule() {
	ip="$1"
	[ -n "$ip" ] || return 1
	case "$ip" in
		*:::*|*[!0-9a-fA-F:]*) return 1 ;;
	esac
	printf '%s\n' "$ip" | grep -q ':' || return 1
	ip -6 route get "$ip" >/dev/null 2>&1
	rc=$?
	[ "$rc" = 0 ] || [ "$rc" = 2 ]
}

is_public_ipv6() {
	ip="$1"
	is_ipv6_rule "$ip" || return 1
	lower=$(printf '%s' "$ip" | tr 'A-F' 'a-f')
	case "$lower" in
		2001:0db8:*|2001:db8:*) return 1 ;;
	esac
	first=${lower%%:*}
	[ -n "$first" ] || return 1
	first_hex=$(printf '%s' "$first" | awk '{
		h = 0
		for (i = 1; i <= length($0); i++) {
			c = substr($0, i, 1)
			v = index("0123456789abcdef", c) - 1
			if (v < 0) exit 1
			h = h * 16 + v
		}
		print h
	}')
	[ -n "$first_hex" ] || return 1
	[ "$first_hex" -ge 8192 ] && [ "$first_hex" -le 16383 ]
}

normalize_mac() {
	printf '%s' "$1" | tr 'A-F' 'a-f'
}

normalize_domain() {
	printf '%s' "$1" | tr 'A-Z' 'a-z' | sed 's/\.$//'
}

verify_password() {
	[ -r "$PP_PASSWD" ] || return 1
	line=$(cat "$PP_PASSWD" 2>/dev/null)
	[ -n "$line" ] || return 1
	salt=${line%%:*}
	hash=${line#*:}
	calc=$(printf '%s%s' "$salt" "$1" | sha256sum | awk '{print $1}')
	[ -n "$calc" ] && [ "$hash" = "$calc" ]
}

set_password() {
	pw="$1"
	[ -n "$pw" ] || return 1
	salt=$(openssl rand -hex 16 2>/dev/null) || return 1
	hash=$(printf '%s%s' "$salt" "$pw" | sha256sum | awk '{print $1}')
	[ -n "$hash" ] || return 1
	umask 077
	printf '%s:%s\n' "$salt" "$hash" > "$PP_PASSWD" || return 1
	chmod 600 "$PP_PASSWD" 2>/dev/null
	return 0
}

lock_panel() {
	exec 9>"$PP_LOCK" 2>/dev/null || return 1
	flock -w 30 9 || return 1
	return 0
}

say() {
	printf '%s\n' "$*" >&2
}
