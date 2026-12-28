#!/bin/sh
# Build the JSON status consumed by the standalone guard panel.

PATH=/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
. /usr/lib/memory-guard/common.sh

mg_load_config
mg_ensure_dirs
tmp=$(mktemp -d /tmp/memory-guard-status.XXXXXX) || exit 1
trap 'rm -rf "$tmp"' EXIT HUP INT TERM

requested_boot=${1:-}
case "$requested_boot" in
	boot-*.log)
		case "$requested_boot" in */*) requested_boot="" ;; esac
		[ -f "/root/boot-logs/$requested_boot" ] || requested_boot=""
		;;
	*) requested_boot="" ;;
esac

awk -v t="$tmp" '
	/^MemTotal:/ { total = $2 }
	/^MemFree:/ { free = $2 }
	/^MemAvailable:/ { avail = $2 }
	/^Buffers:/ { bufs = $2 }
	/^Cached:/ { cached = $2 }
	/^SReclaimable:/ { srecl = $2 }
	/^SwapTotal:/ { stotal = $2 }
	/^SwapFree:/ { sfree = $2 }
	/^Dirty:/ { dirty = $2 }
	/^Shmem:/ { shmem = $2 }
	/^Slab:/ { slab = $2 }
	END {
		printf "MEM_TOTAL_KB=%d\n", total + 0
		printf "MEM_AVAIL_KB=%d\n", avail + 0
		printf "MEM_FREE_KB=%d\n", free + 0
		printf "MEM_BUFS_KB=%d\n", bufs + 0
		printf "MEM_CACHED_KB=%d\n", cached + 0
		printf "MEM_SRECL_KB=%d\n", srecl + 0
		printf "SWAP_TOTAL_KB=%d\n", stotal + 0
		printf "SWAP_FREE_KB=%d\n", sfree + 0
		printf "DIRTY_KB=%d\n", dirty + 0
		printf "SHMEM_KB=%d\n", shmem + 0
		printf "SLAB_KB=%d\n", slab + 0
	}
' /proc/meminfo > "$tmp/mem.sh"
. "$tmp/mem.sh"

total_mb=$((MEM_TOTAL_KB / 1024))
avail_mb=$((MEM_AVAIL_KB / 1024))
free_mb=$((MEM_FREE_KB / 1024))
bufs_mb=$((MEM_BUFS_KB / 1024))
cached_mb=$(((MEM_CACHED_KB + MEM_SRECL_KB) / 1024))
used_mb=$((total_mb - avail_mb))
swap_total_mb=$((SWAP_TOTAL_KB / 1024))
swap_free_mb=$((SWAP_FREE_KB / 1024))
swap_used_mb=$((swap_total_mb - swap_free_mb))

set -- $(cat /proc/loadavg 2>/dev/null)
load1=${1:-0}
load5=${2:-0}
load15=${3:-0}
uptime_seconds=$(cut -d. -f1 /proc/uptime 2>/dev/null)
[ -n "$uptime_seconds" ] || uptime_seconds=0
btime=$(awk '/^btime/ { print $2; exit }' /proc/stat 2>/dev/null)
boot_time=$(date -d "@${btime:-0}" '+%Y-%m-%d %H:%M:%S' 2>/dev/null)
[ -n "$boot_time" ] || boot_time="unknown"
now=$(date +%s)
level=$(mg_level "$avail_mb" "$swap_free_mb")

# ---- memory history & logs -------------------------------------------------
tail -n 200 "$MG_LOG" 2>/dev/null | awk '
	NF >= 5 {
		t = $1; m = $2; s = $3; l = $4; lv = $5
		sub(/^mem=/, "", m); sub(/^swap=/, "", s)
		sub(/^load=/, "", l); sub(/^level=/, "", lv)
		if (t ~ /^[0-9][0-9][0-9][0-9]-/ && m ~ /^[0-9]+$/ && s ~ /^[0-9]+$/ && l ~ /^[0-9.]+$/)
			print t "\t" m "\t" s "\t" l "\t" lv
	}' > "$tmp/history.tsv"
history_json=$(jq -R -s '
	split("\n") | map(select(length > 0) | split("\t") | {
		t: .[0], mem: (.[1] | tonumber), swap: (.[2] | tonumber),
		load: (.[3] | tonumber), level: .[4]
	})' < "$tmp/history.tsv")
logs_json=$(tail -n 100 "$MG_LOG" 2>/dev/null | jq -R -s 'split("\n") | map(select(length > 0))')

# ---- ubus service snapshot ------------------------------------------------
ubus call service list '{}' > "$tmp/ubus.json" 2>/dev/null || printf '{}\n' > "$tmp/ubus.json"
jq -r 'to_entries[] | [
	.key,
	(((.value.instances // {}) | length) | tostring),
	((((.value.instances // {}) | to_entries | map(select(.value.running == true)) | length)) | tostring),
	(((.value.instances // {}) | to_entries | map(.value.pid // empty) | map(tostring) | unique | join(",")))
] | @tsv' "$tmp/ubus.json" > "$tmp/ubus.tsv" 2>/dev/null
jq -r 'to_entries[] | select(((.value.instances // {}) | to_entries | map(select(.value.running == true)) | length) > 0) | .key' \
	"$tmp/ubus.json" > "$tmp/running.txt" 2>/dev/null
svc_running_from_snapshot() { grep -Fxq "$1" "$tmp/running.txt" 2>/dev/null; }

# ---- classify boot layers -------------------------------------------------
{
	awk '!/^#/ && NF { print $1 "\tdropped" }' /etc/boot-orchestrator/drop.list 2>/dev/null
	awk '!/^#/ && NF { print $1 "\tcore" }' /etc/boot-orchestrator/core.list 2>/dev/null
	awk '!/^#/ && NF { print $1 "\tmanual" }' /etc/boot-orchestrator/manual.list 2>/dev/null
	awk '!/^#/ && NF { print $1 "\tdeferred" }' /etc/boot-orchestrator/defer.list 2>/dev/null
	awk '!/^#/ && NF { print $1 "\tautostart" }' /etc/boot-orchestrator/original-enabled.list 2>/dev/null
} | awk -F'\t' '!seen[$1]++ { print $1 "\t" $2 }' > "$tmp/class.tsv"

# ---- process snapshot -----------------------------------------------------
for p in /proc/[0-9]*; do
	[ -r "$p/status" ] || continue
	pid=${p#/proc/}
	rss=$(awk '/^VmRSS:/ { print $2; exit }' "$p/status" 2>/dev/null)
	[ -n "$rss" ] || continue
	comm=$(tr -d '\0' < "$p/comm" 2>/dev/null)
	cmd=$(tr '\0' ' ' < "$p/cmdline" 2>/dev/null | tr '\t' ' ' | cut -c1-140)
	[ -n "$cmd" ] || cmd="[$comm]"
	printf '%s\t%s\n' "$pid" "$rss" >> "$tmp/procs.tsv"
	printf '%s\t%s\t%s\t%s\n' "$rss" "$pid" "$comm" "$cmd" >> "$tmp/top_source.tsv"
done

ls /etc/init.d 2>/dev/null | awk '{ print $1 "\t1" }' > "$tmp/init.tsv"

awk -F'\t' -v OFS='\t' '
	FILENAME == ARGV[1] { cls[$1] = $2; order[++n] = $1; next }
	FILENAME == ARGV[2] { inst[$1] = $2; run[$1] = $3; pids[$1] = $4; next }
	FILENAME == ARGV[3] { rss[$1] = $2; next }
	FILENAME == ARGV[4] { init[$1] = 1; next }
	END {
		for (i = 1; i <= n; i++) {
			s = order[i]
			total = 0
			pc = split(pids[s], a, ",")
			for (j = 1; j <= pc; j++) if (a[j] in rss) total += rss[a[j]]
			r = (inst[s] + 0 > 0) ? ((run[s] + 0 > 0) ? 1 : 0) : -1
			print s, cls[s], inst[s] + 0, r, total, (s in init) ? 1 : 0
		}
	}' "$tmp/class.tsv" "$tmp/ubus.tsv" "$tmp/procs.tsv" "$tmp/init.tsv" > "$tmp/services.tsv"

services_json=$(jq -R -s '
	split("\n") | map(select(length > 0) | split("\t") | {
		name: .[0],
		class: .[1],
		instances: (.[2] | tonumber),
		running: (if (.[3] | tonumber) == 1 then true elif (.[3] | tonumber) == 0 then false else null end),
		rss_kb: (.[4] | tonumber),
		has_init: (.[5] | tonumber) == 1
	})' < "$tmp/services.tsv")
services_counts=$(printf '%s' "$services_json" | jq -c '
	reduce .[] as $s ({core:0, deferred:0, manual:0, autostart:0, dropped:0};
		.[$s["class"]] = ((.[$s["class"]] // 0) + 1)
	)' 2>/dev/null)
[ -n "$services_counts" ] || services_counts='{"core":0,"deferred":0,"manual":0,"autostart":0,"dropped":0}'
services_obj=$(jq -n --argjson list "$services_json" --argjson counts "$services_counts" '{
	counts: $counts,
	total: ($list | length),
	running: ($list | map(select(.running == true)) | length),
	list: $list
}')

# BusyBox sort has no -t/-k, so the top-process source is RSS-first and sorted
# with a plain numeric prefix sort.
sort -rn "$tmp/top_source.tsv" 2>/dev/null | head -n 15 > "$tmp/top.tsv"
processes_json=$(jq -R -s '
	split("\n") | map(select(length > 0) | split("\t") | {
		rss_kb: (.[0] | tonumber), pid: (.[1] | tonumber),
		comm: .[2], cmd: .[3]
	})' < "$tmp/top.tsv")

# ---- boot history & selected timeline ------------------------------------
ls -t /root/boot-logs/boot-*.log 2>/dev/null | head -n 20 > "$tmp/bootlogs.txt"
: > "$tmp/boot_history.tsv"
while IFS= read -r f; do
	[ -n "$f" ] || continue
	name=$(basename "$f")
	epoch=${name#boot-}
	epoch=${epoch%.log}
	case "$epoch" in ''|*[!0-9]*) epoch=0 ;; esac
	btime=$(date -d "@$epoch" '+%Y-%m-%d %H:%M:%S' 2>/dev/null)
	[ -n "$btime" ] || btime="unknown"
	sz=$(wc -c < "$f" 2>/dev/null || echo 0)
	lines=$(wc -l < "$f" 2>/dev/null || echo 0)
	completed=false; grep -q '开机编排全部完成' "$f" 2>/dev/null && completed=true
	full=false; grep -q '阶段 1/6' "$f" 2>/dev/null && full=true
	paused=false; grep -q '软件包队列已暂停' "$f" 2>/dev/null && paused=true
	printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
		"$name" "$epoch" "$btime" "$sz" "$lines" "$completed" "$full" "$paused"
done < "$tmp/bootlogs.txt" > "$tmp/boot_history.tsv"
boot_history_json=$(jq -R -s '
	split("\n") | map(select(length > 0) | split("\t") | {
		file: .[0], epoch: (.[1] | tonumber), boot_time: .[2],
		size: (.[3] | tonumber), lines: (.[4] | tonumber),
		completed: (.[5] == "true"), full: (.[6] == "true"),
		paused: (.[7] == "true")
	})' < "$tmp/boot_history.tsv")

bootlog=""
if [ -n "$requested_boot" ]; then
	bootlog="/root/boot-logs/$requested_boot"
else
	for f in $(cat "$tmp/bootlogs.txt" 2>/dev/null); do
		if grep -q '阶段 1/6' "$f" 2>/dev/null; then
			bootlog=$f
			break
		fi
	done
	[ -n "$bootlog" ] || bootlog=$(head -n 1 "$tmp/bootlogs.txt" 2>/dev/null)
fi
if [ -n "$bootlog" ] && [ -r "$bootlog" ]; then
	grep -E '阶段|\[OK\]|\[WARN\]|\[FAIL\]|编排开始|核心链路与面板全部就绪|软件包队列|开机编排全部完成|\[guard\]|暂停启动|自动续跑' \
		"$bootlog" 2>/dev/null | tail -n 120 | awk '
		{
			t = "—"
			if (match($0, /\+[0-9]+s/)) t = substr($0, RSTART, RLENGTH)
			msg = $0
			sub(/^\[[^]]*\] /, "", msg)
			lv = "info"
			if (msg ~ /\[WARN\]/) lv = "warn"
			else if (msg ~ /\[FAIL\]/) lv = "bad"
			print t "\t" lv "\t" msg
		}' > "$tmp/stages.tsv"
	stages_json=$(jq -R -s '
		split("\n") | map(select(length > 0) | split("\t") | {
			t: .[0], level: .[1], msg: .[2]
		})' < "$tmp/stages.tsv")
	grep -E '\[defer\]|\[skip\]|\[start\]' "$bootlog" 2>/dev/null | tail -n 200 | awk '
		{
			t = "—"
			if (match($0, /\+[0-9]+s/)) t = substr($0, RSTART, RLENGTH)
			msg = $0
			sub(/^\[[^]]*\] +/, "", msg)
			print t "\t" msg
		}' > "$tmp/events.tsv"
	events_json=$(jq -R -s '
		split("\n") | map(select(length > 0) | split("\t") | {
			t: .[0], msg: .[1]
		})' < "$tmp/events.tsv")
else
	stages_json='[]'
	events_json='[]'
fi

defer_done=false; [ -f "$MG_BOOT_STATE/defer-done" ] && defer_done=true
defer_paused=false; [ -f "$MG_BOOT_STATE/defer-paused" ] && defer_paused=true
core_done=false; [ -f "$MG_BOOT_STATE/core-done" ] && core_done=true
panels_done=false; [ -f "$MG_BOOT_STATE/panels-done" ] && panels_done=true
all_done=false; [ -f "$MG_BOOT_STATE/all-done" ] && all_done=true
defer_total=$(awk '!/^#/ && NF { if (!seen[$1]++) n++ } END { print n + 0 }' /etc/boot-orchestrator/defer.list 2>/dev/null)
defer_started=$(ls "$MG_BOOT_STATE"/started-* 2>/dev/null | wc -l | tr -d ' ')
[ -n "$defer_started" ] || defer_started=0
manual_pause=false; [ -f "$MG_STATE/manual-pause" ] && manual_pause=true
: > "$tmp/missing.tsv"
awk '!/^#/ && NF { print $1 }' /etc/boot-orchestrator/defer.list 2>/dev/null | while IFS= read -r name; do
	[ -n "$name" ] || continue
	[ -x "/etc/init.d/$name" ] || printf '%s\n' "$name"
done > "$tmp/missing.tsv"
missing_json=$(jq -R -s 'split("\n") | map(select(length > 0))' < "$tmp/missing.tsv")
selected_boot=""
[ -n "$bootlog" ] && selected_boot=$(basename "$bootlog")
boot_obj=$(jq -n \
	--arg log "$bootlog" --arg selected "$selected_boot" \
	--argjson stages "$stages_json" --argjson events "$events_json" \
	--argjson history "$boot_history_json" --argjson missing "$missing_json" \
	--argjson total "$defer_total" --argjson started "$defer_started" \
	--argjson done "$defer_done" --argjson paused "$defer_paused" \
	--argjson core "$core_done" --argjson panels "$panels_done" --argjson all "$all_done" \
	--argjson manual "$manual_pause" '{
		log: $log,
		selected: $selected,
		stages: $stages,
		events: $events,
		history: $history,
		missing: $missing,
		manual_pause: $manual,
		defer: {total: $total, started: $started, done: $done, paused: $paused},
		core_done: $core,
		panels_done: $panels,
		all_done: $all
	}')

# ---- watch list & daemons -------------------------------------------------
: > "$tmp/watch.tsv"
for svc in $WATCH_SERVICES; do
	[ -n "$svc" ] || continue
	if svc_running_from_snapshot "$svc"; then run=true; else run=false; fi
	f="$MG_STATE/watch-$svc.times"
	restarts=$(awk -v now="$now" '$1 + 0 > now - 3600 { c++ } END { print c + 0 }' "$f" 2>/dev/null)
	last=$(tail -n 1 "$f" 2>/dev/null)
	case "$last" in ''|*[!0-9]*) last=0 ;; esac
	printf '%s\t%s\t%s\t%s\n' "$svc" "$run" "${restarts:-0}" "$last"
done > "$tmp/watch.tsv"
watch_json=$(jq -R -s '
	split("\n") | map(select(length > 0) | split("\t") | {
		name: .[0], running: (.[1] == "true"),
		restarts_1h: (.[2] | tonumber), last_restart: (.[3] | tonumber)
	})' < "$tmp/watch.tsv")

: > "$tmp/daemons.tsv"
for entry in \
	"memory-guard:阈值控制与看护" \
	"boot-orchestrator:开机时序编排" \
	"boot-watchdog:核心链路守护" \
	"dsh-resource-guard:黑匣子与重任务闸门" \
	"privacy-panel:自动库与日志守护"; do
	name=${entry%%:*}
	detail=${entry#*:}
	if svc_running_from_snapshot "$name"; then run=true; else run=false; fi
	printf '%s\t%s\t%s\n' "$name" "$run" "$detail"
done > "$tmp/daemons.tsv"
daemons_json=$(jq -R -s '
	split("\n") | map(select(length > 0) | split("\t") | {
		name: .[0], running: (.[1] == "true"), detail: .[2]
	})' < "$tmp/daemons.tsv")

daemon_updated=$(sed -n 's/^updated=//p' "$MG_STATE/state" 2>/dev/null | head -n 1)
case "$daemon_updated" in ''|*[!0-9]*) daemon_updated=0 ;; esac
if svc_running_from_snapshot memory-guard; then daemon_running=true; else daemon_running=false; fi
daemon_obj=$(jq -n --argjson running "$daemon_running" --argjson updated "$daemon_updated" --arg level "$level" '{
	running: $running, updated: $updated, level: $level
}')

config_json=$(jq -n \
	--arg ENABLED "$ENABLED" \
	--arg AUTO_UPDATE_MEM_MIN "$AUTO_UPDATE_MEM_MIN" \
	--arg SOFT_MB "$SOFT_MB" \
	--arg HARD_MB "$HARD_MB" \
	--arg CRITICAL_MB "$CRITICAL_MB" \
	--arg SWAP_MIN_MB "$SWAP_MIN_MB" \
	--arg DEFER_MIN_MB "$DEFER_MIN_MB" \
	--arg RESUME_MB "$RESUME_MB" \
	--arg SAMPLE_SEC "$SAMPLE_SEC" \
	--arg MAX_LOAD "$MAX_LOAD" \
	--arg WATCH_MAX_PER_HOUR "$WATCH_MAX_PER_HOUR" \
	--arg WATCH_SERVICES "$WATCH_SERVICES" \
	--arg AUTO_RESUME "$AUTO_RESUME" \
	--arg AUTO_RECLAIM "$AUTO_RECLAIM" \
	--arg WATCHDOG "$WATCHDOG" '{
		ENABLED: $ENABLED,
		AUTO_UPDATE_MEM_MIN: $AUTO_UPDATE_MEM_MIN,
		SOFT_MB: $SOFT_MB,
		HARD_MB: $HARD_MB,
		CRITICAL_MB: $CRITICAL_MB,
		SWAP_MIN_MB: $SWAP_MIN_MB,
		DEFER_MIN_MB: $DEFER_MIN_MB,
		RESUME_MB: $RESUME_MB,
		SAMPLE_SEC: $SAMPLE_SEC,
		MAX_LOAD: $MAX_LOAD,
		WATCH_MAX_PER_HOUR: $WATCH_MAX_PER_HOUR,
		WATCH_SERVICES: $WATCH_SERVICES,
		AUTO_RESUME: $AUTO_RESUME,
		AUTO_RECLAIM: $AUTO_RECLAIM,
		WATCHDOG: $WATCHDOG
	}')

memory_obj=$(jq -n \
	--argjson total "$total_mb" --argjson used "$used_mb" --argjson avail "$avail_mb" \
	--argjson free "$free_mb" --argjson buffers "$bufs_mb" --argjson cached "$cached_mb" \
	--argjson stotal "$swap_total_mb" --argjson sused "$swap_used_mb" --argjson sfree "$swap_free_mb" \
	--argjson dirty "$DIRTY_KB" --argjson shmem "$SHMEM_KB" --argjson slab "$SLAB_KB" \
	--arg l1 "$load1" --arg l5 "$load5" --arg l15 "$load15" \
	--argjson uptime "$uptime_seconds" --arg boot_time "$boot_time" \
	--argjson swappiness "$(cat /proc/sys/vm/swappiness 2>/dev/null || echo 0)" \
	--argjson min_free "$(cat /proc/sys/vm/min_free_kbytes 2>/dev/null || echo 0)" '{
		total_mb: $total, used_mb: $used, available_mb: $avail, free_mb: $free,
		buffers_mb: $buffers, cached_mb: $cached,
		swap_total_mb: $stotal, swap_used_mb: $sused, swap_free_mb: $sfree,
		dirty_kb: $dirty, shmem_mb: ($shmem / 1024 | floor), slab_mb: ($slab / 1024 | floor),
		load1: $l1, load5: $l5, load15: $l15,
		uptime_seconds: $uptime, boot_time: $boot_time,
		swappiness: $swappiness, min_free_kbytes: $min_free
	}')

jq -n \
	--argjson ok true \
	--argjson time "$now" \
	--arg time_str "$(date '+%Y-%m-%d %H:%M:%S')" \
	--arg level "$level" \
	--argjson memory "$memory_obj" \
	--argjson config "$config_json" \
	--argjson daemon "$daemon_obj" \
	--argjson boot "$boot_obj" \
	--argjson services "$services_obj" \
	--argjson processes "$processes_json" \
	--argjson watch "$watch_json" \
	--argjson daemons "$daemons_json" \
	--argjson history "$history_json" \
	--argjson logs "$logs_json" '{
		ok: $ok,
		time: $time,
		time_str: $time_str,
		level: $level,
		memory: $memory,
		config: $config,
		daemon: $daemon,
		boot: $boot,
		services: $services,
		processes: $processes,
		watch: $watch,
		daemons: $daemons,
		history: $history,
		logs: $logs
	}'
