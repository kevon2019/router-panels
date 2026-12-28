#!/bin/sh
# Resolve the active ad/advanced groups (manual groups or automatic Top-N),
# fetch their source files, validate domains/IPs, and apply changes.

PATH=/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
. /usr/lib/privacy-panel/common.sh

AUTO_DIR="$PP_LISTS/auto"
LOG=/tmp/privacy-panel-auto.log
MAX_BYTES=8388608
MAX_DOMAINS_SOURCE=500000
MAX_IPS_SOURCE=100000
MAX_IPS6_SOURCE=100000
MAX_DOMAINS_COMBINED=1000000
MAX_IPS_COMBINED=100000
MAX_IPS6_COMBINED=100000
STALE=86400
RETRY=3600
MEM_MIN=300

# The dashboard can raise/lower the safety floor without editing this script.
# Keep a sane default if the config key is missing or malformed.
_cfg_mem_min=$(cfg_get AUTO_UPDATE_MEM_MIN 2>/dev/null)
case "$_cfg_mem_min" in
	''|*[!0-9]*) _cfg_mem_min=300 ;;
esac
if [ "$_cfg_mem_min" -ge 50 ] && [ "$_cfg_mem_min" -le 4096 ]; then
	MEM_MIN="$_cfg_mem_min"
else
	MEM_MIN=300
fi
unset _cfg_mem_min

log() {
	msg="$(date '+%Y-%m-%d %H:%M:%S') $*"
	printf '%s\n' "$msg" >> "$LOG" 2>/dev/null
	logger -t privacy-panel-auto "$*" 2>/dev/null
}

# Domains: plain, hosts, dnsmasq address=/local=/server=, and simple Adblock.
normalize_list() {
	in="$1"
	out="$2"
	awk '
		{
			line = $0
			sub(/\r$/, "", line)
			sub(/^[ \t]+/, "", line)
			sub(/[ \t]+$/, "", line)
			if (line == "" || line ~ /^[#!]/ || line ~ /^\[/) next
			if (line ~ /^@@/) next
			dom = ""
			if (line ~ /^(0\.0\.0\.0|127\.0\.0\.1|::1?|::|255\.255\.255\.255)[ \t]+/) {
				split(line, a)
				dom = a[2]
			} else if (line ~ /^\|\|/) {
				sub(/^\|\|/, "", line)
				sub(/\^.*$/, "", line)
				sub(/\$.*$/, "", line)
				dom = line
			} else if (line ~ /^(address|local|server)=\//) {
				sub(/^[a-z]+=\//, "", line)
				sub(/\/.*/, "", line)
				dom = line
			} else {
				if (line ~ /#/) next
				if (line ~ /[ \t]/) sub(/[ \t].*$/, "", line)
				dom = line
			}
			dom = tolower(dom)
			sub(/^\*\./, "", dom)
			sub(/^\.+/, "", dom)
			sub(/\.$/, "", dom)
			if (length(dom) > 253) next
			if (dom ~ /^[0-9.]+$/ || dom ~ /:/) next
			if (dom == "localhost") next
			if (dom ~ /\.(local|lan|internal|localhost)$/) next
			if (dom !~ /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/) next
			print dom
		}' "$in" | LC_ALL=C sort -u > "$out"
	wc -l < "$out" | tr -d ' '
}

# Public IPv4 addresses from standalone/basic Adblock lines. IPv6, hosts sink
# addresses, domains and dnsmasq rules are deliberately ignored.
normalize_ip_list() {
	in="$1"
	out="$2"
	awk '
		function public_ip(x, a) {
			split(x, a, ".")
			if (a[1] == "" || a[2] == "" || a[3] == "" || a[4] == "") return 0
			for (i = 1; i <= 4; i++) {
				if (a[i] !~ /^[0-9]+$/ || length(a[i]) > 3 || a[i] + 0 > 255) return 0
			}
			if (a[1] == 0 || a[1] == 10 || a[1] == 127 || a[1] >= 224) return 0
			if (a[1] == 169 && a[2] == 254) return 0
			if (a[1] == 172 && a[2] >= 16 && a[2] <= 31) return 0
			if (a[1] == 192 && a[2] == 168) return 0
			if (a[1] == 100 && a[2] >= 64 && a[2] <= 127) return 0
			if (a[1] == 198 && (a[2] == 18 || a[2] == 19)) return 0
			if (a[1] == 192 && a[2] == 0 && a[3] == 2) return 0
			if (a[1] == 198 && a[2] == 51 && a[3] == 100) return 0
			if (a[1] == 203 && a[2] == 0 && a[3] == 113) return 0
			return 1
		}
		{
			line = $0
			sub(/\r$/, "", line)
			sub(/^[ \t]+/, "", line)
			sub(/[ \t]+$/, "", line)
			if (line == "" || line ~ /^[#!]/ || line ~ /^\[/) next
			if (line ~ /^@@/) next
			if (line ~ /^(0\.0\.0\.0|127\.0\.0\.1|::1?|::)[ \t]+/) next
			if (line ~ /^(address|local|server)=\//) next
			if (line ~ /^\|\|/) {
				sub(/^\|\|/, "", line)
				sub(/\^.*$/, "", line)
				sub(/\$.*$/, "", line)
			} else {
				if (line ~ /#/) next
				if (line ~ /[ \t]/) sub(/[ \t].*$/, "", line)
			}
			if (line !~ /^[0-9]{1,3}(\.[0-9]{1,3}){3}$/) next
			if (!public_ip(line)) next
			print line
		}' "$in" | LC_ALL=C sort -u > "$out"
	wc -l < "$out" | tr -d ' '
}

# Global-unicast IPv6 addresses from the same standalone/Adblock formats.
normalize_ip6_list() {
	in="$1"
	out="$2"
	awk '
		function hexnum(h, i, v, n) {
			n = 0
			for (i = 1; i <= length(h); i++) {
				v = index("0123456789abcdef", substr(h, i, 1)) - 1
				if (v < 0) return -1
				n = n * 16 + v
			}
			return n
		}
		function public6(x, y, a, h) {
			y = tolower(x)
			if (y !~ /^[0-9a-f:]+$/ || y !~ /:/ || y ~ /:::/ || y ~ /^::/) return 0
			split(y, a, ":")
			if (a[1] == "" || a[1] !~ /^[0-9a-f]{1,4}$/) return 0
			h = hexnum(a[1])
			if (h < 8192 || h > 16383) return 0
			if (y ~ /^2001:0?db8:/) return 0
			return 1
		}
		{
			line = $0
			sub(/\r$/, "", line)
			sub(/^[ \t]+/, "", line)
			sub(/[ \t]+$/, "", line)
			if (line == "" || line ~ /^[#!]/ || line ~ /^\[/) next
			if (line ~ /^@@/) next
			if (line ~ /^(0\.0\.0\.0|127\.0\.0\.1|::1?|::)[ \t]+/) next
			if (line ~ /^(address|local|server)=\//) next
			if (line ~ /^\|\|/) {
				sub(/^\|\|/, "", line)
				sub(/\^.*$/, "", line)
				sub(/\$.*$/, "", line)
			} else {
				if (line ~ /#/) next
				if (line ~ /[ \t]/) sub(/[ \t].*$/, "", line)
			}
			if (line ~ /^\[.*\]$/) {
				sub(/^\[/, "", line)
				sub(/\]$/, "", line)
			}
			if (line !~ /:/) next
			if (line ~ /[^0-9a-fA-F:]/) next
			if (!public6(line)) next
			print tolower(line)
		}' "$in" | LC_ALL=C sort -u > "$out"
	wc -l < "$out" | tr -d ' '
}

# dnsmasq address=/example.com/ also matches every subdomain.  Drop entries
# such as ads.example.com when example.com is already in the same list; this
# shrinks merged multi-source lists substantially without losing any match.
compact_domains() {
	in="$1"
	out="$2"
	awk '
		NR == FNR { all[$0] = 1; next }
		{
			d = $0
			p = d
			while (sub(/^[^.]+\./, "", p)) {
				if (p in all) next
			}
			print d
		}' "$in" "$in" > "$out"
}

category_due() {
	cat="$1"
	stamp="$AUTO_DIR/$cat.stamp"
	now="$(date +%s)"
	if [ -f "$stamp" ]; then
		m="$(stat -c %Y "$stamp" 2>/dev/null || echo 0)"
		[ $((now - m)) -lt "$STALE" ] && return 1
		return 0
	fi
	try="$AUTO_DIR/$cat.try"
	if [ -f "$try" ]; then
		m="$(stat -c %Y "$try" 2>/dev/null || echo 0)"
		[ $((now - m)) -lt "$RETRY" ] && return 1
	fi
	return 0
}

fixed_url() {
	case "$1" in
		anti-ad) printf '%s\n' 'https://anti-ad.net/domains.txt' ;;
		oisd-small) printf '%s\n' 'https://small.oisd.nl/domainswild2' ;;
		oisd-big) printf '%s\n' 'https://big.oisd.nl/domainswild2' ;;
		*) return 1 ;;
	esac
}

# Resolve a category into URL<TAB>label lines. Return 0 with sources, 1 when a
# manual group has no usable sources, 2 when automatic mode has no eligible
# catalog sources (do not erase an existing useful list for 2).
resolve_sources() {
	cat="$1"
	out="$2"
	groups="$PP_AUTO_GROUPS"
	[ -r "$groups" ] || groups="$PP_AUTO_GROUPS_DEFAULT"
	[ -r "$groups" ] || { log "$cat: group config missing"; return 1; }
	catalog="$PP_AUTO_CATALOG"
	: > "$tmp/catalog.tsv"
	if [ -r "$catalog" ]; then
		jq -r '.repos[] | select(.eligible) as $r | $r.variants[] | ["catalog:"+$r.id+":"+.id, (.url // ""), (.kind // "domain")] | @tsv' "$catalog" > "$tmp/catalog.tsv" 2>/dev/null || : > "$tmp/catalog.tsv"
	fi
	mode="$(jq -r --arg c "$cat" '.categories[$c].mode // "manual"' "$groups" 2>/dev/null)"
	refs="$tmp/$cat.refs"
	: > "$refs"
	if [ "$mode" = "auto" ]; then
		[ -r "$catalog" ] || { log "$cat: automatic mode needs catalog"; return 2; }
		n="$(jq -r --arg c "$cat" '.categories[$c].auto_top // 1' "$groups" 2>/dev/null)"
		case "$n" in ''|*[!0-9]*) n=1 ;; esac
		[ "$n" -ge 1 ] || n=1
		[ "$n" -le 10 ] || n=10
		ip="$(jq -r --arg c "$cat" '(.categories[$c].auto_include_ip // false) | tostring' "$groups" 2>/dev/null)"
		printf '%s\n' "$n" > "$tmp/$cat.limit"
		jq -r --argjson n "$n" --argjson ip "$ip" '
			# Archived repositories are never chosen automatically.  Emit
			# every healthy candidate in quality order; fetch_category stops
			# once $n primary sources have downloaded successfully, so a dead
			# or malformed source falls through to the next candidate.
			([.repos[] | select(.eligible and ((.archived // false) | not))] | sort_by(-.stars)) as $all
			| ($all[] as $r
				| ($r.variants[] | select(.id == $r.primary)) as $v
				| "catalog:\($r.id):\($v.id)"),
			  (if $ip
				then ($all[:$n][] as $r
					| $r.variants[] | select((.kind // "domain") == "ip" and (.autoip // false))
					| "catalog:\($r.id):\(.id)")
				else empty end)
		' "$catalog" > "$refs" 2>/dev/null || : > "$refs"
		[ -s "$refs" ] || { log "$cat: automatic mode has no eligible sources"; return 2; }
	else
		gid="$(jq -r --arg c "$cat" '.categories[$c].active_group // ""' "$groups" 2>/dev/null)"
		[ -n "$gid" ] || gid="$(jq -r --arg c "$cat" '.categories[$c].groups[0].id // ""' "$groups" 2>/dev/null)"
		jq -r --arg c "$cat" --arg g "$gid" '.categories[$c].groups[]? | select(.id == $g) | .sources[]?' "$groups" > "$refs" 2>/dev/null || : > "$refs"
		if [ ! -s "$refs" ]; then
			for g in recommended "$gid"; do
				[ -n "$g" ] || continue
				jq -r --arg c "$cat" --arg g "$g" '.categories[$c].groups[]? | select(.id == $g) | .sources[]?' "$groups" > "$refs" 2>/dev/null
				[ -s "$refs" ] && break
			done
		fi
	fi
	: > "$out"
	while IFS= read -r ref; do
		[ -n "$ref" ] || continue
		case "$ref" in
			fixed:*)
				fid="${ref#fixed:}"
				u="$(fixed_url "$fid")" || { log "$cat: unknown fixed source $fid"; continue; }
				printf '%s\t%s\n' "$u" "fixed:$fid" >> "$out"
				;;
			catalog:*)
				line="$(awk -F '\t' -v r="$ref" '$1 == r { print; exit }' "$tmp/catalog.tsv")"
				[ -n "$line" ] || { log "$cat: catalog source unavailable $ref"; continue; }
				u="$(printf '%s' "$line" | cut -f2)"
				[ -n "$u" ] || continue
				if [ "$mode" = "auto" ]; then
					kind="$(printf '%s' "$line" | cut -f3)"
					if [ "$kind" = "ip" ]; then
						lbl="auto-ip:ref:$ref"
					else
						lbl="auto-primary:ref:$ref"
					fi
				else
					lbl="ref:$ref"
				fi
				printf '%s\t%s\n' "$u" "$lbl" >> "$out"
				;;
			url:*)
				u="${ref#url:}"
				valid_source_url "$u" || { log "$cat: invalid custom URL"; continue; }
				printf '%s\t%s\n' "$u" "custom" >> "$out"
				;;
			*)
				log "$cat: unknown source reference $ref"
				;;
		esac
	done < "$refs"
	awk -F '\t' '!seen[$1]++' "$out" > "$out.uniq" && mv "$out.uniq" "$out"
	[ -s "$out" ] || { log "$cat: no usable sources"; return 1; }
	return 0
}

fetch_url() {
	url="$1"
	out="$2"
	# NOTE: this curl is built without zlib/brotli, so --compressed makes it
	# exit immediately with "option --compressed: the installed libcurl
	# version doesn't support this".  Fetch plain text and let the server send
	# it uncompressed; all supported sources are text lists anyway.
	_fetch_curl() {
		curl -fsSL --proto '=https' --tlsv1.2 \
			--connect-timeout 15 --max-time 240 \
			--speed-limit 8000 --speed-time 30 \
			--max-filesize "$MAX_BYTES" --retry 2 --retry-delay 2 \
			-A 'privacy-panel/1.0' "$1" -o "$2"
	}
	case "$url" in
		https://raw.githubusercontent.com/*)
			if _fetch_curl "https://gh-proxy.com/$url" "$out"; then
				return 0
			fi
			# Do not leave a partial mirror response behind for the retry.
			: > "$out"
			;;
	esac
	_fetch_curl "$url" "$out"
}

fetch_source() {
	cat="$1"
	url="$2"
	label="$3"
	key="$(printf '%s' "$url" | sha256sum | awk '{print $1}')"
	printf '%s\n' "$key" >> "$manifest"
	raw="$tmp/$cat-$key.raw"
	if ! dl_err=$(fetch_url "$url" "$raw" 2>&1); then
		dl_err=$(printf '%s' "$dl_err" | tail -n 1)
		log "$cat: download failed: $url${dl_err:+ ($dl_err)}"
		return 1
	fi
	dc="$(normalize_list "$raw" "$tmp/$cat-$key.dom")"
	ic="$(normalize_ip_list "$raw" "$tmp/$cat-$key.ip")"
	ic6="$(normalize_ip6_list "$raw" "$tmp/$cat-$key.ip6")"
	if [ "$dc" -eq 0 ] && [ "$ic" -eq 0 ] && [ "$ic6" -eq 0 ]; then
		log "$cat: no valid domains/IPs: $url"
		return 1
	fi
	if [ "$dc" -gt "$MAX_DOMAINS_SOURCE" ] || [ "$ic" -gt "$MAX_IPS_SOURCE" ] || [ "$ic6" -gt "$MAX_IPS6_SOURCE" ]; then
		log "$cat: source too large ($dc domains, $ic IPs): $url"
		return 1
	fi
	changed=0
	dom_cache="$AUTO_DIR/$cat-$key.txt"
	ip_cache="$AUTO_DIR/$cat-$key.ips.txt"
	ip6_cache="$AUTO_DIR/$cat-$key.ips6.txt"
	if [ -f "$dom_cache" ] && cmp -s "$dom_cache" "$tmp/$cat-$key.dom"; then
		rm -f "$tmp/$cat-$key.dom"
	else
		mv "$tmp/$cat-$key.dom" "$dom_cache" || return 1
		changed=1
	fi
	if [ -f "$ip_cache" ] && cmp -s "$ip_cache" "$tmp/$cat-$key.ip"; then
		rm -f "$tmp/$cat-$key.ip"
	else
		mv "$tmp/$cat-$key.ip" "$ip_cache" || return 1
		changed=1
	fi
	if [ -f "$ip6_cache" ] && cmp -s "$ip6_cache" "$tmp/$cat-$key.ip6"; then
		rm -f "$tmp/$cat-$key.ip6"
	else
		mv "$tmp/$cat-$key.ip6" "$ip6_cache" || return 1
		changed=1
	fi
	[ "$changed" = 1 ] && CAT_CHANGED=1
	CAT_OK=$((CAT_OK + 1))
	return 0
}

fetch_category() {
	cat="$1"
	CAT_OK=0
	CAT_CHANGED=0
	CAT_DOMAIN_CHANGED=0
	CAT_IP_CHANGED=0
	CAT_IP6_CHANGED=0
	sources="$tmp/$cat.sources"
	resolve_sources "$cat" "$sources"
	rc=$?
	[ "$rc" = 0 ] || return "$rc"
	manifest="$tmp/$cat.keys"
	: > "$manifest"
	auto_limit=0
	[ -r "$tmp/$cat.limit" ] && auto_limit="$(cat "$tmp/$cat.limit" 2>/dev/null)"
	case "$auto_limit" in ''|*[!0-9]*) auto_limit=0 ;; esac
	primary_ok=0
	while IFS='	' read -r url label; do
		[ -n "$url" ] || continue
		case "$label" in
			auto-primary:*)
				if [ "$auto_limit" -gt 0 ] && [ "$primary_ok" -ge "$auto_limit" ]; then
					continue
				fi
				;;
		esac
		if fetch_source "$cat" "$url" "$label"; then
			case "$label" in
				auto-primary:*) primary_ok=$((primary_ok + 1)) ;;
			esac
		fi
	done < "$sources"
	if [ "$auto_limit" -gt 0 ] && [ "$primary_ok" -lt "$auto_limit" ]; then
		log "$cat: automatic mode wanted $auto_limit sources, only $primary_ok succeeded"
	fi
	LC_ALL=C sort -u "$manifest" > "$manifest.sorted" && mv "$manifest.sorted" "$manifest" || return 1
	# Prune cache files for sources that are no longer active.
	for f in "$AUTO_DIR/$cat-"*.txt; do
		[ -e "$f" ] || continue
		case "$f" in *.ips.txt|*.ips6.txt) continue ;; esac
		k="${f##*/$cat-}"; k="${k%.txt}"
		grep -qxF "$k" "$manifest" || rm -f "$f"
	done
	for f in "$AUTO_DIR/$cat-"*.ips.txt; do
		[ -e "$f" ] || continue
		k="${f##*/$cat-}"; k="${k%.ips.txt}"
		grep -qxF "$k" "$manifest" || rm -f "$f"
	done
	for f in "$AUTO_DIR/$cat-"*.ips6.txt; do
		[ -e "$f" ] || continue
		k="${f##*/$cat-}"; k="${k%.ips6.txt}"
		grep -qxF "$k" "$manifest" || rm -f "$f"
	done
	: > "$tmp/$cat.combined"
	: > "$tmp/$cat.combined-ips"
	: > "$tmp/$cat.combined-ips6"
	while IFS= read -r key; do
		[ -r "$AUTO_DIR/$cat-$key.txt" ] && cat "$AUTO_DIR/$cat-$key.txt" >> "$tmp/$cat.combined"
		[ -r "$AUTO_DIR/$cat-$key.ips.txt" ] && cat "$AUTO_DIR/$cat-$key.ips.txt" >> "$tmp/$cat.combined-ips"
		[ -r "$AUTO_DIR/$cat-$key.ips6.txt" ] && cat "$AUTO_DIR/$cat-$key.ips6.txt" >> "$tmp/$cat.combined-ips6"
	done < "$manifest"
	LC_ALL=C sort -u "$tmp/$cat.combined" > "$tmp/$cat.combined.sorted" || return 1
	LC_ALL=C sort -u "$tmp/$cat.combined-ips" > "$tmp/$cat.combined-ips.sorted" || return 1
	LC_ALL=C sort -u "$tmp/$cat.combined-ips6" > "$tmp/$cat.combined-ips6.sorted" || return 1
	compact_domains "$tmp/$cat.combined.sorted" "$tmp/$cat.combined.compact" || return 1
	mv "$tmp/$cat.combined.compact" "$tmp/$cat.combined.sorted" || return 1
	dc="$(wc -l < "$tmp/$cat.combined.sorted" | tr -d ' ')"
	ic="$(wc -l < "$tmp/$cat.combined-ips.sorted" | tr -d ' ')"
	ic6="$(wc -l < "$tmp/$cat.combined-ips6.sorted" | tr -d ' ')"
	if [ "$dc" -eq 0 ] && [ "$ic" -eq 0 ] && [ "$ic6" -eq 0 ]; then
		log "$cat: no usable entries after validation; keeping old list"
		return 1
	fi
	if [ "$dc" -gt "$MAX_DOMAINS_COMBINED" ] || [ "$ic" -gt "$MAX_IPS_COMBINED" ] || [ "$ic6" -gt "$MAX_IPS6_COMBINED" ]; then
		log "$cat: combined list too large ($dc domains, $ic IPv4, $ic6 IPv6); keeping old list"
		return 1
	fi
	dst_dom="$PP_LISTS/$cat-auto.txt"
	dst_ip="$PP_LISTS/$cat-auto-ips.txt"
	dst_ip6="$PP_LISTS/$cat-auto-ips6.txt"
	if [ ! -f "$dst_dom" ] || ! cmp -s "$tmp/$cat.combined.sorted" "$dst_dom"; then
		mv "$tmp/$cat.combined.sorted" "$dst_dom" || return 1
		CAT_DOMAIN_CHANGED=1
		CAT_CHANGED=1
	fi
	if [ ! -f "$dst_ip" ] || ! cmp -s "$tmp/$cat.combined-ips.sorted" "$dst_ip"; then
		mv "$tmp/$cat.combined-ips.sorted" "$dst_ip" || return 1
		CAT_IP_CHANGED=1
		CAT_CHANGED=1
	fi
	if [ ! -f "$dst_ip6" ] || ! cmp -s "$tmp/$cat.combined-ips6.sorted" "$dst_ip6"; then
		mv "$tmp/$cat.combined-ips6.sorted" "$dst_ip6" || return 1
		CAT_IP6_CHANGED=1
		CAT_CHANGED=1
	fi
	chmod 644 "$dst_dom" "$dst_ip" "$dst_ip6" 2>/dev/null
	date '+%Y-%m-%d %H:%M:%S' > "$AUTO_DIR/$cat.try"
	[ "$CAT_OK" -gt 0 ] || { log "$cat: all sources failed"; return 1; }
	log "$cat: sources-ok=$CAT_OK changed=$CAT_CHANGED domains=$dc ipv4=$ic ipv6=$ic6"
	return 0
}

MODE=if-stale
ONLY=""
while [ $# -gt 0 ]; do
	case "$1" in
		--force) MODE=force; shift ;;
		--if-stale) MODE=if-stale; shift ;;
		--category)
			[ -n "${2:-}" ] || { log "missing category"; exit 2; }
			ONLY="$2"; shift 2 ;;
		*) shift ;;
	esac
done
case "$ONLY" in ""|ads|adv) ;; *) log "bad category: $ONLY"; exit 2 ;; esac

DUE_ADS=0
DUE_ADV=0
if [ "$MODE" = "force" ]; then
	case "$ONLY" in
		ads) DUE_ADS=1 ;;
		adv) DUE_ADV=1 ;;
		*) DUE_ADS=1; DUE_ADV=1 ;;
	esac
else
	if { [ -z "$ONLY" ] || [ "$ONLY" = "ads" ]; } && is_enabled ENABLE_ADS_AUTO && category_due ads; then
		DUE_ADS=1
	fi
	if { [ -z "$ONLY" ] || [ "$ONLY" = "adv" ]; } && is_enabled ENABLE_ADV_AUTO && category_due adv; then
		DUE_ADV=1
	fi
fi
[ "$DUE_ADS" = 1 ] || [ "$DUE_ADV" = 1 ] || exit 0

avail="$(awk '/^MemAvailable:/ { print int($2 / 1024) }' /proc/meminfo 2>/dev/null)"
[ -n "$avail" ] || avail=0
if [ "$avail" -lt "$MEM_MIN" ]; then
	log "skip: MemAvailable=${avail}MB below ${MEM_MIN}MB safety threshold"
	exit 3
fi

mkdir -p "$AUTO_DIR" || exit 1
tmp="$(mktemp -d /tmp/privacy-panel-auto.XXXXXX)" || exit 1
trap 'rm -rf "$tmp"' EXIT HUP INT TERM

ADS_CHANGED=0; ADS_IP_CHANGED=0; ADS_IP6_CHANGED=0; ADS_OK=0; ADS_RESULT=0
ADV_CHANGED=0; ADV_IP_CHANGED=0; ADV_IP6_CHANGED=0; ADV_OK=0; ADV_RESULT=0
if [ "$DUE_ADS" = 1 ]; then
	fetch_category ads
	ADS_RESULT=$?
	ADS_CHANGED=$CAT_CHANGED
	ADS_IP_CHANGED=$CAT_IP_CHANGED
	ADS_IP6_CHANGED=$CAT_IP6_CHANGED
	ADS_OK=$CAT_OK
fi
if [ "$DUE_ADV" = 1 ]; then
	fetch_category adv
	ADV_RESULT=$?
	ADV_CHANGED=$CAT_CHANGED
	ADV_IP_CHANGED=$CAT_IP_CHANGED
	ADV_IP6_CHANGED=$CAT_IP6_CHANGED
	ADV_OK=$CAT_OK
fi

APPLY_DNS=0
APPLY_FW=0
if [ "$ADS_CHANGED" = 1 ] && is_enabled ENABLE_ADS_AUTO; then APPLY_DNS=1; fi
if [ "$ADV_CHANGED" = 1 ] && is_enabled ENABLE_ADV_AUTO; then APPLY_DNS=1; fi
if [ "$ADS_IP_CHANGED" = 1 ] && is_enabled ENABLE_ADS_AUTO; then APPLY_FW=1; fi
if [ "$ADV_IP_CHANGED" = 1 ] && is_enabled ENABLE_ADV_AUTO; then APPLY_FW=1; fi
if [ "$ADS_IP6_CHANGED" = 1 ] && is_enabled ENABLE_ADS_AUTO; then APPLY_FW=1; fi
if [ "$ADV_IP6_CHANGED" = 1 ] && is_enabled ENABLE_ADV_AUTO; then APPLY_FW=1; fi
if [ "$APPLY_DNS" = 1 ]; then
	if ! /usr/lib/privacy-panel/apply-dns.sh >/tmp/privacy-panel-apply.log 2>&1; then
		log "apply-dns failed"
		exit 1
	fi
fi
if [ "$APPLY_FW" = 1 ]; then
	if ! /usr/lib/privacy-panel/firewall.sh >/tmp/privacy-panel-firewall.log 2>&1; then
		log "firewall apply failed"
		exit 1
	fi
fi

if [ "$DUE_ADS" = 1 ]; then
	if [ "$ADS_RESULT" = 0 ] && [ "$ADS_OK" -gt 0 ]; then
		date '+%Y-%m-%d %H:%M:%S' > "$AUTO_DIR/ads.stamp"
	fi
	if [ "$ADS_RESULT" != 0 ]; then
		log "ads update failed (result=$ADS_RESULT)"
	fi
fi
if [ "$DUE_ADV" = 1 ]; then
	if [ "$ADV_RESULT" = 0 ] && [ "$ADV_OK" -gt 0 ]; then
		date '+%Y-%m-%d %H:%M:%S' > "$AUTO_DIR/adv.stamp"
	fi
	if [ "$ADV_RESULT" != 0 ]; then
		log "adv update failed (result=$ADV_RESULT)"
	fi
fi

# Result 2 means automatic mode has no eligible sources; keep the existing list.
if [ "$ADS_RESULT" = 1 ] || [ "$ADV_RESULT" = 1 ]; then exit 1; fi
if [ "$DUE_ADS" = 1 ] && [ "$ADS_RESULT" = 2 ]; then exit 0; fi
if [ "$DUE_ADV" = 1 ] && [ "$ADV_RESULT" = 2 ]; then exit 0; fi
exit 0
