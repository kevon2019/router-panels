#!/bin/sh
# Periodically check the two automatic categories. The updater itself checks
# per-category timestamps, so this loop only performs network I/O when a list
# is missing or older than its refresh interval.

PATH=/usr/sbin:/usr/bin:/sbin:/bin
. /usr/lib/privacy-panel/common.sh

while true; do
	sleep 300
	/usr/lib/privacy-panel/ai-check.sh 2>/dev/null || true
	if ! is_enabled ENABLE_ADS_AUTO && ! is_enabled ENABLE_ADV_AUTO; then
		continue
	fi
	exec 9>"$PP_LOCK" 2>/dev/null || continue
	if flock -w 5 9; then
		if [ ! -r "$PP_AUTO_CATALOG" ]; then
			/usr/lib/privacy-panel/refresh-auto-catalog.sh >/dev/null 2>&1
		else
			m="$(stat -c %Y "$PP_AUTO_CATALOG" 2>/dev/null || echo 0)"
			if [ $(( $(date +%s) - m )) -ge 86400 ]; then
				/usr/lib/privacy-panel/refresh-auto-catalog.sh >/dev/null 2>&1
			fi
		fi
		/usr/lib/privacy-panel/update-auto-lists.sh --if-stale >/dev/null 2>&1
	fi
	exec 9>&-
done
