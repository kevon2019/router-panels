#!/bin/sh
# Shared helpers for the memory / boot / watchdog guard.

MG_CONFIG=/etc/memory-guard/config
MG_STATE=/var/run/memory-guard
MG_LOG=/root/boot-logs/memory-guard.log
MG_ERR=/root/boot-logs/memory-guard.err
MG_BOOT_STATE=/var/run/boot-orchestrator
MG_PRIVACY_CONFIG=/etc/privacy-panel/config

mg_defaults() {
	ENABLED=1
	SOFT_MB=300
	HARD_MB=180
	CRITICAL_MB=100
	SWAP_MIN_MB=80
	DEFER_MIN_MB=200
	RESUME_MB=300
	MAX_LOAD=6
	SAMPLE_SEC=15
	WATCH_MAX_PER_HOUR=3
	WATCH_SERVICES="uhttpd dnsmasq dropbear privacy-panel v6-panel istore-health memory-guard"
	AUTO_RESUME=1
	AUTO_RECLAIM=1
	WATCHDOG=1
	AUTO_UPDATE_MEM_MIN=300
}

mg_auto_update_min() {
	v=$(awk -F= '$1 == "AUTO_UPDATE_MEM_MIN" { print $2; exit }' "$MG_PRIVACY_CONFIG" 2>/dev/null)
	case "$v" in
		''|*[!0-9]*) v=300 ;;
	esac
	if [ "$v" -lt 50 ] || [ "$v" -gt 4096 ]; then
		v=300
	fi
	printf '%s\n' "$v"
}

mg_load_config() {
	mg_defaults
	[ -r "$MG_CONFIG" ] && . "$MG_CONFIG"
	case "$SOFT_MB" in ''|*[!0-9]*) SOFT_MB=300 ;; esac
	case "$HARD_MB" in ''|*[!0-9]*) HARD_MB=180 ;; esac
	case "$CRITICAL_MB" in ''|*[!0-9]*) CRITICAL_MB=100 ;; esac
	case "$SWAP_MIN_MB" in ''|*[!0-9]*) SWAP_MIN_MB=80 ;; esac
	case "$DEFER_MIN_MB" in ''|*[!0-9]*) DEFER_MIN_MB=200 ;; esac
	case "$RESUME_MB" in ''|*[!0-9]*) RESUME_MB=300 ;; esac
	case "$MAX_LOAD" in ''|*[!0-9]*) MAX_LOAD=6 ;; esac
	case "$SAMPLE_SEC" in ''|*[!0-9]*) SAMPLE_SEC=15 ;; esac
	case "$WATCH_MAX_PER_HOUR" in ''|*[!0-9]*) WATCH_MAX_PER_HOUR=3 ;; esac
	case "$WATCH_SERVICES" in *[!A-Za-z0-9_.\ -]*) WATCH_SERVICES="uhttpd dnsmasq dropbear privacy-panel v6-panel istore-health memory-guard" ;; esac
	[ -n "$WATCH_SERVICES" ] || WATCH_SERVICES="uhttpd dnsmasq dropbear privacy-panel v6-panel istore-health memory-guard"
	AUTO_UPDATE_MEM_MIN=$(mg_auto_update_min)
}

mg_ensure_dirs() {
	mkdir -p "$MG_STATE" /root/boot-logs 2>/dev/null
}

mg_mem_available_mb() {
	awk '/^MemAvailable:/ { print int($2 / 1024); exit }' /proc/meminfo 2>/dev/null
}

mg_swap_free_mb() {
	awk '/^SwapFree:/ { print int($2 / 1024); exit }' /proc/meminfo 2>/dev/null
}

mg_load_avg() {
	cut -d' ' -f1-3 /proc/loadavg 2>/dev/null
}

mg_level() {
	_m=${1:-0}
	_s=${2:-0}
	if [ "$_m" -lt "$CRITICAL_MB" ] || [ "$_s" -lt 30 ]; then
		echo critical
	elif [ "$_m" -lt "$HARD_MB" ] || [ "$_s" -lt "$SWAP_MIN_MB" ]; then
		echo high
	elif [ "$_m" -lt "$SOFT_MB" ]; then
		echo warn
	else
		echo ok
	fi
}

mg_svc_running() {
	ubus call service list "{\"name\":\"$1\"}" 2>/dev/null | grep -q '"running": *true'
}

mg_log() {
	mg_ensure_dirs
	printf '%s %s\n' "$(date '+%Y-%m-%dT%H:%M:%S')" "$*" >> "$MG_LOG" 2>/dev/null
	logger -t memory-guard "$*" 2>/dev/null
}

mg_rotate_log() {
	sz=$(wc -c < "$MG_LOG" 2>/dev/null || echo 0)
	if [ "${sz:-0}" -gt 2097152 ]; then
		tail -c 1048576 "$MG_LOG" > "$MG_LOG.tmp" 2>/dev/null && mv "$MG_LOG.tmp" "$MG_LOG"
	fi
}
