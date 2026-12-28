#!/bin/sh
# Memory / boot-sequence / service watchdog daemon.
#
# Design:
#   - Sample MemAvailable/SwapFree/load continuously and keep a bounded history.
#   - Warn below SOFT_MB, high below HARD_MB, critical below CRITICAL_MB.
#   - While the boot defer queue is running, pause it while memory is tight and
#     auto-resume it after memory recovers.
#   - Online-restart a small, configurable set of watched services with a
#     per-service hourly limit and cooldown.
#   - Detect the pahole case where procd keeps respawning boot-orchestrator
#     because an orphaned flock is still held; clear only the provably stale lock.

PATH=/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
. /usr/lib/memory-guard/common.sh

mg_load_config
mg_ensure_dirs
mg_rotate_log

# One daemon instance. procd handles respawns.
exec 9>"$MG_STATE/daemon.lock" 2>/dev/null || exit 1
flock -n 9 || exit 0
exec 2>>"$MG_ERR"

last_level=""
last_reclaim=0
last_resume=0
boot_lock_hits=0

queue_ok() { # mem swap load
	awk -v m="$1" -v s="$2" -v l="$3" -v mm="$DEFER_MIN_MB" -v sm="$SWAP_MIN_MB" -v lm="$MAX_LOAD" \
		'BEGIN { exit !(m >= mm && s >= sm && l < lm) }'
}

resume_ok() { # mem swap load
	awk -v m="$1" -v s="$2" -v l="$3" -v mm="$RESUME_MB" -v sm="$SWAP_MIN_MB" -v lm="$MAX_LOAD" \
		'BEGIN { exit !(m >= mm && s >= sm && l < lm) }'
}

watch_times() {
	printf '%s/watch-%s.times' "$MG_STATE" "$1"
}

watch_count_1h() {
	f=$(watch_times "$1")
	now=$2
	[ -r "$f" ] || { echo 0; return; }
	awk -v now="$now" '$1 + 0 > now - 3600 { c++ } END { print c + 0 }' "$f"
}

boot_lock_live_fd() {
	for p in /proc/[0-9]*; do
		[ -d "$p/fd" ] || continue
		for fd in "$p"/fd/*; do
			l=$(readlink "$fd" 2>/dev/null) || continue
			[ "$l" = "/var/run/boot-orchestrator/lock" ] && return 0
		done
	done
	return 1
}

check_boot_lock() {
	[ -f "$MG_BOOT_STATE/all-done" ] || { boot_lock_hits=0; return; }
	if mg_svc_running boot-orchestrator; then
		boot_lock_hits=0
		return
	fi
	[ -f "$MG_BOOT_STATE/lock" ] || { boot_lock_hits=0; return; }
	if flock -n /var/run/boot-orchestrator/lock true 2>/dev/null; then
		boot_lock_hits=0
		return
	fi
	if boot_lock_live_fd; then
		boot_lock_hits=0
		return
	fi
	boot_lock_hits=$((boot_lock_hits + 1))
	if [ "$boot_lock_hits" -ge 3 ]; then
		mg_log "boot-orchestrator 未运行且锁无存活持有者；清理陈旧锁，交给 procd 重启"
		mv /var/run/boot-orchestrator/lock "/var/run/boot-orchestrator/lock.stale-$(date +%s)" 2>/dev/null
		boot_lock_hits=0
	fi
}

check_watchdog() {
	now=$1
	[ "$WATCHDOG" = 1 ] || return
	[ -f "$MG_BOOT_STATE/all-done" ] || return
	# Do not add churn while the system is already critically short of memory.
	[ "$2" = critical ] && return
	for svc in $WATCH_SERVICES; do
		[ -n "$svc" ] || continue
		[ "$svc" = memory-guard ] && continue
		[ -x "/etc/init.d/$svc" ] || continue
		mg_svc_running "$svc" && continue
		f=$(watch_times "$svc")
		last=$(tail -n 1 "$f" 2>/dev/null)
		case "$last" in ''|*[!0-9]*) last=0 ;; esac
		[ $((now - last)) -lt 600 ] && continue
		cnt=$(watch_count_1h "$svc" "$now")
		if [ "${cnt:-0}" -ge "$WATCH_MAX_PER_HOUR" ]; then
			deny="$MG_STATE/watch-$svc.denylog"
			dlast=$(cat "$deny" 2>/dev/null)
			case "$dlast" in ''|*[!0-9]*) dlast=0 ;; esac
			if [ $((now - dlast)) -ge 600 ]; then
				mg_log "看护跳过 $svc：近 1 小时已重启 ${cnt} 次，达到上限"
				echo "$now" > "$deny"
			fi
			continue
		fi
		timeout 30 "/etc/init.d/$svc" start >/dev/null 2>&1 9>&-
		rc=$?
		printf '%s\n' "$now" >> "$f"
		tail -n 20 "$f" > "$f.tmp" 2>/dev/null && mv "$f.tmp" "$f"
		mg_log "看护重启 $svc rc=$rc（近 1 小时第 $((cnt + 1)) 次）"
	done
}

mg_log "内存守护狗启动：MemAvailable=$(mg_mem_available_mb)MB SwapFree=$(mg_swap_free_mb)MB load=$(mg_load_avg)"
mg_log "阈值：SOFT=${SOFT_MB} HARD=${HARD_MB} CRITICAL=${CRITICAL_MB} SWAP_MIN=${SWAP_MIN_MB} DEFER_MIN=${DEFER_MIN_MB} RESUME=${RESUME_MB} SAMPLE=${SAMPLE_SEC}s"

while :; do
	mg_load_config
	mg_rotate_log

	m=$(mg_mem_available_mb)
	s=$(mg_swap_free_mb)
	l=$(mg_load_avg)
	[ -n "$m" ] || m=0
	[ -n "$s" ] || s=0
	[ -n "$l" ] || l="0 0 0"
	l1=${l%% *}
	lv=$(mg_level "$m" "$s")
	now=$(date +%s)

	printf '%s mem=%s swap=%s load=%s level=%s\n' \
		"$(date '+%Y-%m-%dT%H:%M:%S')" "$m" "$s" "$l1" "$lv" >> "$MG_LOG" 2>/dev/null

	{
		printf 'level=%s\n' "$lv"
		printf 'mem=%s\n' "$m"
		printf 'swap=%s\n' "$s"
		printf 'load=%s\n' "$l1"
		printf 'updated=%s\n' "$now"
	} > "$MG_STATE/state.tmp" 2>/dev/null && mv "$MG_STATE/state.tmp" "$MG_STATE/state"

	if [ "$lv" != "$last_level" ]; then
		mg_log "内存水位变化：${last_level:-unknown} -> $lv（MemAvailable=${m}MB SwapFree=${s}MB load=$l）"
		last_level=$lv
	fi

	if [ "$ENABLED" != 1 ]; then
		rm -f "$MG_STATE/low" "$MG_STATE/pause-defer"
		sleep "$SAMPLE_SEC" 9>&-
		continue
	fi

	if [ "$m" -lt "$SOFT_MB" ]; then
		touch "$MG_STATE/low"
	else
		rm -f "$MG_STATE/low"
	fi

	# Keep the boot defer queue paused while memory/swap/load are outside bounds.
	if [ -f "$MG_STATE/manual-pause" ] && [ ! -f "$MG_BOOT_STATE/defer-done" ]; then
		touch "$MG_STATE/pause-defer"
	elif [ ! -f "$MG_BOOT_STATE/defer-done" ]; then
		if queue_ok "$m" "$s" "$l1"; then
			rm -f "$MG_STATE/pause-defer"
		else
			[ -f "$MG_STATE/pause-defer" ] || mg_log "暂停启动队列：MemAvailable=${m}MB SwapFree=${s}MB load=$l1"
			touch "$MG_STATE/pause-defer"
		fi
	else
		rm -f "$MG_STATE/pause-defer"
	fi

	# Auto-resume a paused queue only after memory is comfortably above the
	# pause threshold, load is calm, and the heavy-task gate is open.
	if [ "$AUTO_RESUME" = 1 ] && [ -f "$MG_BOOT_STATE/defer-paused" ] && \
		[ ! -f "$MG_BOOT_STATE/defer-done" ] && [ ! -f /var/run/dsh-guard/pause-heavy ] && \
		[ ! -f "$MG_STATE/manual-pause" ]; then
		if resume_ok "$m" "$s" "$l1" && [ $((now - last_resume)) -ge 300 ]; then
			rm -f "$MG_STATE/pause-defer"
			mg_log "内存恢复到 ${m}MB，自动续跑启动队列"
			timeout 60 /usr/sbin/boot-resume-defer.sh >/dev/null 2>&1 9>&-
			rc=$?
			last_resume=$now
			mg_log "自动续跑启动队列 rc=$rc"
		fi
	fi

	# Under real pressure, drop only reclaimable page cache; never drop swap or
	# touch process memory. Rate-limit to once per 5 minutes.
	if [ "$AUTO_RECLAIM" = 1 ] && [ "$m" -lt "$HARD_MB" ]; then
		case "$lv" in
			high|critical)
				if [ $((now - last_reclaim)) -ge 300 ]; then
					sync
					echo 1 > /proc/sys/vm/drop_caches 2>/dev/null
					last_reclaim=$now
					mg_log "内存${lv}，回收页缓存：MemAvailable=${m}MB SwapFree=${s}MB"
				fi
				;;
		esac
	fi

	check_boot_lock
	check_watchdog "$now" "$lv"

	sleep "$SAMPLE_SEC" 9>&-
done
