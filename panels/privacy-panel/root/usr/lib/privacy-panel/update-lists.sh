#!/bin/sh
# Download and validate the phone-telemetry blocklists, then install them.

PATH=/usr/sbin:/usr/bin:/sbin:/bin
. /usr/lib/privacy-panel/common.sh

BASE=https://bufanche.com/downloads/privacy-blocklist
UA='privacy-panel/1.0 (OpenWrt)'

tmp=$(mktemp -d /tmp/privacy-panel-update.XXXXXX) || { say "mktemp failed"; exit 1; }
trap 'rm -rf "$tmp"' EXIT HUP INT TERM

fetch() {
	url="$1"
	out="$2"
	i=1
	while [ "$i" -le 3 ]; do
		if curl -fsSL --proto '=https' --tlsv1.2 --max-time 60 --max-filesize 5242880 -A "$UA" "$url" -o "$out"; then
			return 0
		fi
		[ "$i" -lt 3 ] && sleep 2
		i=$((i + 1))
	done
	say "下载失败: $url"
	return 1
}

fetch "$BASE/domains-A.txt" "$tmp/A.raw" || exit 1
fetch "$BASE/domains-AB.txt" "$tmp/AB.raw" || exit 1
fetch "$BASE/ip-list.txt" "$tmp/ip.raw" || exit 1
fetch "$BASE/NOTICE.txt" "$tmp/NOTICE.txt" || exit 1

clean_domains() {
	src="$1"
	dst="$2"
	awk '
		{
			gsub(/\r/, "")
			sub(/^[ \t]+/, "")
			sub(/[ \t]+$/, "")
			if ($0 == "" || $0 ~ /^#/) next
			print tolower($0)
		}' "$src" | LC_ALL=C sort -u > "$dst"
}

validate_domains() {
	f="$1"
	label="$2"
	min="$3"
	n=$(wc -l < "$f" | tr -d ' ')
	[ "$n" -ge "$min" ] || { say "$label 清单条目过少 ($n)"; return 1; }
	bad=$(grep -Ev '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$' "$f" | head -n 1)
	[ -z "$bad" ] || { say "$label 清单含无效域名: $bad"; return 1; }
	awk 'length($0) > 253 { exit 1 }' "$f" || { say "$label 清单含过长域名"; return 1; }
	return 0
}

clean_domains "$tmp/A.raw" "$tmp/A.txt"
clean_domains "$tmp/AB.raw" "$tmp/AB.txt"
validate_domains "$tmp/A.txt" "A" 100 || exit 1
validate_domains "$tmp/AB.txt" "AB" 500 || exit 1

a_count=$(wc -l < "$tmp/A.txt" | tr -d ' ')
ab_count=$(wc -l < "$tmp/AB.txt" | tr -d ' ')
[ "$ab_count" -ge "$a_count" ] || { say "AB 清单小于 A 清单"; exit 1; }

awk 'NR == FNR { a[$0] = 1; next } !($0 in a)' "$tmp/A.txt" "$tmp/AB.txt" |
	LC_ALL=C sort -u > "$tmp/B.txt"
b_count=$(wc -l < "$tmp/B.txt" | tr -d ' ')
[ "$b_count" -ge 300 ] || { say "B 清单条目过少 ($b_count)"; exit 1; }

listdate=$(grep -m1 -oE '20[0-9]{2}-[0-9]{2}-[0-9]{2}' "$tmp/AB.raw" | head -n 1)
[ -n "$listdate" ] || listdate="unknown"

awk '
	{
		gsub(/\r/, "")
		sub(/^[ \t]+/, "")
		if ($0 == "" || $0 ~ /^#/) next
		print $1
	}' "$tmp/ip.raw" | LC_ALL=C sort -u > "$tmp/ip.txt"
ip_count=$(wc -l < "$tmp/ip.txt" | tr -d ' ')
[ "$ip_count" -ge 1 ] && [ "$ip_count" -le 100 ] || { say "IP 清单条数异常 ($ip_count)"; exit 1; }
while IFS= read -r ip; do
	is_public_ipv4 "$ip" || { say "IP 清单含无效或非公网地址: $ip"; exit 1; }
done < "$tmp/ip.txt"

mkdir -p "$PP_LISTS" || exit 1
stage="$PP_DIR/.lists-new.$$"
rm -rf "$stage"
mkdir -p "$stage" || exit 1
cp "$tmp/A.txt" "$stage/A.txt" || { rm -rf "$stage"; exit 1; }
cp "$tmp/B.txt" "$stage/B.txt" || { rm -rf "$stage"; exit 1; }
cp "$tmp/AB.txt" "$stage/AB.txt" || { rm -rf "$stage"; exit 1; }
cp "$tmp/ip.txt" "$stage/ip.txt" || { rm -rf "$stage"; exit 1; }
cp "$tmp/NOTICE.txt" "$stage/NOTICE.txt" || { rm -rf "$stage"; exit 1; }
chmod 644 "$stage"/* 2>/dev/null

for f in A.txt B.txt AB.txt NOTICE.txt; do
	mv "$stage/$f" "$PP_LISTS/$f" || { rm -rf "$stage"; exit 1; }
done
mv "$stage/ip.txt" "$PP_DIR/iplist.txt" || { rm -rf "$stage"; exit 1; }
rm -rf "$stage"

printf '%s\n' "$(date '+%Y-%m-%d %H:%M:%S')" > "$PP_LISTS/updated" || exit 1
printf '%s\n' "$listdate" > "$PP_LISTS/listdate" || exit 1
printf '%s\n' "$a_count" > "$PP_LISTS/count-A" || exit 1
printf '%s\n' "$b_count" > "$PP_LISTS/count-B" || exit 1
printf '%s\n' "$ab_count" > "$PP_LISTS/count-AB" || exit 1
chmod 644 "$PP_LISTS"/* "$PP_DIR/iplist.txt" 2>/dev/null
exit 0
