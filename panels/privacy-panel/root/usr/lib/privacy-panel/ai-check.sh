#!/bin/sh
# Lightweight due-time check for the privacy panel's AI jobs.
# Called by auto-update-daemon.sh every 5 minutes.  It does not invoke the AI
# itself; it only ensures due files exist and launches ai-run.sh when due.
PATH=/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
. /usr/lib/privacy-panel/common.sh

LOG=/tmp/privacy-panel-ai.log

mkdir -p "$PP_AI_DIR" "$PP_AI_REPORTS" 2>/dev/null || exit 0

next_at_hm() {
	want_h="$1"
	want_m="$2"
	now=$(date +%s)
	h=$(date +%H)
	m=$(date +%M)
	s=$(date +%S)
	h=$(( ${h#0} + 0 ))
	m=$(( ${m#0} + 0 ))
	s=$(( ${s#0} + 0 ))
	cur=$((h * 3600 + m * 60 + s))
	target=$((want_h * 3600 + want_m * 60))
	if [ "$cur" -ge "$target" ]; then
		delta=$((86400 - cur + target))
	else
		delta=$((target - cur))
	fi
	echo $((now + delta))
}

ensure_next() {
	file="$1"
	hour="$2"
	minute="$3"
	extra_days="$4"
	value=""
	[ -r "$file" ] && value=$(cat "$file" 2>/dev/null)
	case "$value" in
		''|*[!0-9]*) value="" ;;
	esac
	[ -n "$value" ] && return 0
	value=$(next_at_hm "$hour" "$minute")
	[ "$extra_days" -gt 0 ] && value=$((value + extra_days * 86400))
	printf '%s\n' "$value" > "$file" 2>/dev/null
	chmod 644 "$file" 2>/dev/null
}

# Initial schedule: next 01:30 for the quarterly rules job and next 05:30 at
# least two days out for the semiannual database review.  Once a job completes,
# the worker writes the next calendar interval itself.
ensure_next "$PP_AI_NEXT_QUARTERLY" 1 30 0
ensure_next "$PP_AI_NEXT_SEMIANNUAL" 5 30 2

is_enabled ENABLE_AI_UPDATE || exit 0

if [ -f "$LOG" ]; then
	size=$(wc -c < "$LOG" 2>/dev/null || echo 0)
	case "$size" in ''|*[!0-9]*) size=0 ;; esac
	if [ "$size" -gt 4194304 ]; then
		tail -c 2097152 "$LOG" > "$LOG.tmp" 2>/dev/null && mv "$LOG.tmp" "$LOG"
	fi
fi

launch() {
	mode="$1"
	file="$2"
	now=$(date +%s)
	due=$(cat "$file" 2>/dev/null)
	case "$due" in ''|*[!0-9]*) due=0 ;; esac
	[ "$now" -ge "$due" ] || return 0
	# One privacy AI job at a time.  The AI prompt lock is separate and is
	# shared with the Smart Proxy panel.
	if ! flock -n "$PP_AI_LOCK" true 2>/dev/null; then
		return 0
	fi
	# Set a retry before launch so a crash cannot cause a 5-minute loop.
	printf '%s\n' $((now + 21600)) > "$file" 2>/dev/null || true
	chmod 644 "$file" 2>/dev/null
	printf '%s launched %s\n' "$(date '+%F %T')" "$mode" >> "$LOG"
	nohup /usr/lib/privacy-panel/ai-run.sh "$mode" scheduled </dev/null >> "$LOG" 2>&1 &
}

launch quarterly "$PP_AI_NEXT_QUARTERLY"
launch semiannual "$PP_AI_NEXT_SEMIANNUAL"
exit 0
