#!/bin/sh
# 后台扫描体积，写入 /tmp/sysman-sizes.txt（路径 字节数）
OUT=/tmp/sysman-sizes.txt
TMP=$OUT.$$
: > "$TMP"
for p in /mnt/apps /mnt/data/opt/docker /overlay/upper /tmp /www; do
	k=$(du -sk "$p" 2>/dev/null | cut -f1)
	[ -n "$k" ] && echo "$p $((k*1024))" >> "$TMP"
done
# 重点软件包体积（按文件清单求和）
for pkg in dsh open-box cloudflared docker dockerd luci-app-store portainer taskd; do
	f="/usr/lib/opkg/info/$pkg.list"
	[ -f "$f" ] || continue
	total=0
	while read -r f2; do
		[ -f "$f2" ] || continue
		s=$(stat -c %s "$f2" 2>/dev/null)
		[ -n "$s" ] && total=$((total+s))
	done < "$f"
	[ "$total" -gt 0 ] && echo "$pkg $total" >> "$TMP"
done
mv "$TMP" "$OUT"
