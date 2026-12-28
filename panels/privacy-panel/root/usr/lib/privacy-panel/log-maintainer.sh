#!/bin/sh
# Keep the query log bounded in /tmp.

PATH=/usr/sbin:/usr/bin:/sbin:/bin
LOG=/tmp/privacy-panel-dns.log
MAX=2097152
KEEP=1500
MAX_BLOCKED=5000

while true; do
	sleep 30
	[ -f "$LOG" ] || continue
	size=$(wc -c < "$LOG" 2>/dev/null | tr -d ' ')
	[ -n "$size" ] || continue
	if [ "$size" -gt "$MAX" ]; then
		tmp="${LOG}.tmp.$$"
		total=$(wc -l < "$LOG" 2>/dev/null | tr -d ' ')
		cut=1
		if [ -n "$total" ] && [ "$total" -gt "$KEEP" ]; then
			cut=$((total - KEEP + 1))
		fi
		# Keep older blocked hits (terminal info is resolved when displayed)
		# plus the newest KEEP lines; drop the noisy middle ground.
		head -n $((cut - 1)) "$LOG" 2>/dev/null |
			grep -E ' config .* is NXDOMAIN' 2>/dev/null |
			tail -n "$MAX_BLOCKED" > "$tmp" 2>/dev/null
		tail -n +$cut "$LOG" 2>/dev/null >> "$tmp" 2>/dev/null
		if [ -s "$tmp" ]; then
			cat "$tmp" > "$LOG" 2>/dev/null
		fi
		rm -f "$tmp"
	fi
done
