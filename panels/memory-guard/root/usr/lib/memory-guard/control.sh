#!/bin/sh
# Validated configuration / control helper for the memory guard panel.

PATH=/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
. /usr/lib/memory-guard/common.sh

mg_ensure_dirs
mg_load_config

usage() {
	echo "usage: $0 set KEY VALUE | service_toggle NAME ENABLED | drop_caches | pause_defer | resume_defer | restart_daemon | apply_config | prune_missing_defer | optimize_memory | optimize_boot | optimize_watchdog | optimize_all" >&2
	exit 2
}

in_range() { # value min max
	case "$1" in ''|*[!0-9]*) return 1 ;; esac
	[ "$1" -ge "$2" ] && [ "$1" -le "$3" ]
}

write_config_value() { # file key value quoted(0/1)
	file=$1
	key=$2
	val=$3
	quoted=$4
	dir=$(dirname "$file")
	mkdir -p "$dir" 2>/dev/null
	tmp=$(mktemp "$dir/.$(basename "$file").XXXXXX") || return 1
	awk -F= -v k="$key" -v v="$val" '
		BEGIN { done = 0 }
		/^[[:space:]]*#/ { print; next }
		$1 == k { print k "=" v; done = 1; next }
		{ print }
		END { if (!done) print k "=" v }
	' "$file" > "$tmp" 2>/dev/null || { rm -f "$tmp"; return 1; }
	if [ "$quoted" = 1 ]; then
		# awk already wrote key=value; wrap only this key's value in quotes.
		awk -F= -v k="$key" -v v="\"$val\"" '
			$1 == k { print k "=" v; next }
			{ print }
		' "$tmp" > "$tmp.q" 2>/dev/null || { rm -f "$tmp" "$tmp.q"; return 1; }
		mv "$tmp.q" "$tmp" || { rm -f "$tmp" "$tmp.q"; return 1; }
	fi
	mv "$tmp" "$file" || { rm -f "$tmp"; return 1; }
	if [ "$file" = "$MG_PRIVACY_CONFIG" ]; then
		chmod 600 "$file" 2>/dev/null
	else
		chmod 644 "$file" 2>/dev/null
	fi
	return 0
}

set_key() {
	key=$1
	val=$2
	case "$key" in
		SOFT_MB) in_range "$val" 100 1000 || { echo "SOFT_MB 需在 100-1000 之间" >&2; return 2; } ;;
		HARD_MB) in_range "$val" 50 500 || { echo "HARD_MB 需在 50-500 之间" >&2; return 2; } ;;
		CRITICAL_MB) in_range "$val" 30 300 || { echo "CRITICAL_MB 需在 30-300 之间" >&2; return 2; } ;;
		SWAP_MIN_MB) in_range "$val" 10 1000 || { echo "SWAP_MIN_MB 需在 10-1000 之间" >&2; return 2; } ;;
		DEFER_MIN_MB) in_range "$val" 100 500 || { echo "DEFER_MIN_MB 需在 100-500 之间" >&2; return 2; } ;;
		RESUME_MB) in_range "$val" 150 1000 || { echo "RESUME_MB 需在 150-1000 之间" >&2; return 2; } ;;
		SAMPLE_SEC) in_range "$val" 5 300 || { echo "SAMPLE_SEC 需在 5-300 之间" >&2; return 2; } ;;
		MAX_LOAD) in_range "$val" 1 20 || { echo "MAX_LOAD 需在 1-20 之间" >&2; return 2; } ;;
		WATCH_MAX_PER_HOUR) in_range "$val" 0 20 || { echo "WATCH_MAX_PER_HOUR 需在 0-20 之间" >&2; return 2; } ;;
		AUTO_UPDATE_MEM_MIN) in_range "$val" 100 2000 || { echo "AUTO_UPDATE_MEM_MIN 需在 100-2000 之间" >&2; return 2; } ;;
		ENABLED|AUTO_RESUME|AUTO_RECLAIM|WATCHDOG)
			case "$val" in 0|1) ;; *) echo "$key 只能是 0 或 1" >&2; return 2 ;; esac
			;;
		WATCH_SERVICES)
			[ -n "$val" ] || { echo "WATCH_SERVICES 不能为空" >&2; return 2; }
			[ "${#val}" -le 256 ] || { echo "WATCH_SERVICES 过长" >&2; return 2; }
			case "$val" in *[!A-Za-z0-9_.\ -]*) echo "WATCH_SERVICES 含有非法字符" >&2; return 2 ;; esac
			for svc in $val; do
				[ -x "/etc/init.d/$svc" ] || { echo "服务不存在：$svc" >&2; return 2; }
			done
			;;
		*) echo "不支持的配置项：$key" >&2; return 2 ;;
	esac

	if [ "$key" = "AUTO_UPDATE_MEM_MIN" ]; then
		write_config_value "$MG_PRIVACY_CONFIG" "$key" "$val" 0 || { echo "写入隐私面板配置失败" >&2; return 1; }
	else
		case "$key" in
			WATCH_SERVICES) write_config_value "$MG_CONFIG" "$key" "$val" 1 ;;
			*) write_config_value "$MG_CONFIG" "$key" "$val" 0 ;;
		esac || { echo "写入内存守护配置失败" >&2; return 1; }
	fi
	mg_log "配置更新：$key=$val"
	return 0
}

prune_missing_defer() {
	f=/etc/boot-orchestrator/defer.list
	drop=/etc/boot-orchestrator/drop.list
	[ -f "$f" ] || { echo "找不到 defer.list" >&2; return 1; }
	tmp=$(mktemp /tmp/mg-defer.XXXXXX) || return 1
	removed=""
	while IFS= read -r line; do
		case "$line" in
			''|'#'*) printf '%s\n' "$line" >> "$tmp"; continue ;;
		esac
		name=$(printf '%s\n' "$line" | awk '{ print $1 }')
		if [ -x "/etc/init.d/$name" ]; then
			printf '%s\n' "$line" >> "$tmp"
		else
			removed="${removed}${removed:+ }$name"
		fi
	done < "$f"
	if [ -z "$removed" ]; then
		rm -f "$tmp"
		echo "延后队列没有缺失 init 脚本的条目"
		return 0
	fi
	stamp=$(date +%Y%m%d-%H%M%S)-$$
	cp -a "$f" "/root/boot-logs/guard-defer.list.bak-$stamp" 2>/dev/null
	mv "$tmp" "$f" || { rm -f "$tmp"; echo "写入 defer.list 失败" >&2; return 1; }
	chmod 644 "$f"
	if [ -f "$drop" ]; then
		cp -a "$drop" "/root/boot-logs/guard-drop.list.bak-$stamp" 2>/dev/null
	else
		: > "$drop"
		chmod 600 "$drop"
	fi
	for n in $removed; do
		grep -qxF "$n" "$drop" 2>/dev/null || printf '%s\n' "$n" >> "$drop"
	done
	mg_log "清理无 init 脚本的延后项：$removed"
	echo "已清理无 init 脚本的延后项并移入 drop.list：$removed"
	return 0
}

optimize_memory() {
	rc=0
	set_key ENABLED 1 || rc=1
	set_key AUTO_UPDATE_MEM_MIN 300 || rc=1
	set_key SOFT_MB 300 || rc=1
	set_key HARD_MB 180 || rc=1
	set_key CRITICAL_MB 100 || rc=1
	set_key SWAP_MIN_MB 80 || rc=1
	set_key AUTO_RECLAIM 1 || rc=1
	sync
	echo 1 > /proc/sys/vm/drop_caches 2>/dev/null
	echo "内存守护推荐配置：总开关开，自动更新门槛 300MB，预警 300/紧张 180/紧急 100MB，Swap 保留 80MB，自动回收开；已回收页缓存。"
	return $rc
}

optimize_boot() {
	rc=0
	set_key DEFER_MIN_MB 200 || rc=1
	set_key RESUME_MB 300 || rc=1
	set_key MAX_LOAD 6 || rc=1
	set_key AUTO_RESUME 1 || rc=1
	if [ -f /etc/boot-orchestrator/core.list ] && ! grep -qxF 'memory-guard' /etc/boot-orchestrator/core.list; then
		printf 'memory-guard\n' >> /etc/boot-orchestrator/core.list
		echo "已把 memory-guard 加入开机核心清单"
	fi
	prune_missing_defer || rc=1
	if [ -f "$MG_BOOT_STATE/defer-paused" ] && [ ! -f "$MG_STATE/manual-pause" ] && [ ! -f "$MG_STATE/pause-defer" ]; then
		/usr/sbin/boot-resume-defer.sh || true
	fi
	echo "开机时序推荐配置：暂停门槛 200MB、自动续跑门槛 300MB、load<6、自动续跑开。"
	return $rc
}

optimize_watchdog() {
	rc=0
	recommended="uhttpd dnsmasq dropbear privacy-panel v6-panel istore-health memory-guard"
	merged=""
	for svc in $WATCH_SERVICES $recommended; do
		[ -x "/etc/init.d/$svc" ] || continue
		case " $merged " in
			*" $svc "*) ;;
			*) merged="${merged}${merged:+ }$svc" ;;
		esac
	done
	[ -n "$merged" ] || merged="uhttpd dnsmasq dropbear memory-guard"
	set_key WATCH_SERVICES "$merged" || rc=1
	set_key WATCHDOG 1 || rc=1
	set_key WATCH_MAX_PER_HOUR 3 || rc=1
	echo "服务看护推荐配置：已开启，单服务每小时最多 3 次；看护列表：$merged"
	return $rc
}

optimize_all() {
	rc=0
	optimize_memory || rc=1
	optimize_boot || rc=1
	optimize_watchdog || rc=1
	echo "一键优化完成。"
	return $rc
}

service_toggle() {
	name=$1
	enabled=$2
	case "$name" in
		''|*[!A-Za-z0-9_.-]*) echo "服务名非法" >&2; return 2 ;;
	esac
	case "$enabled" in
		0|1) ;;
		*) echo "enabled 只能是 0 或 1" >&2; return 2 ;;
	esac
	[ -x "/etc/init.d/$name" ] || { echo "服务不存在或没有 init 脚本：$name" >&2; return 2; }
	if grep -qxF "$name" /etc/boot-orchestrator/core.list 2>/dev/null || \
		grep -qxF "$name" /etc/boot-orchestrator/manual.list 2>/dev/null; then
		echo "核心链路/人工阶段服务不支持在此开关：$name" >&2
		return 2
	fi
	exec 7>"$MG_STATE/control.lock" 2>/dev/null
	flock -w 10 7 || { echo "配置正在被其他操作占用" >&2; return 1; }
	defer=/etc/boot-orchestrator/defer.list
	drop=/etc/boot-orchestrator/drop.list
	[ -f "$defer" ] || { echo "找不到 defer.list" >&2; return 1; }
	was_deferred=0
	awk -v n="$name" '!/^#/ && $1 == n { found = 1 } END { exit !found }' "$defer" 2>/dev/null && was_deferred=1
	prio=$(awk -v n="$name" '!/^#/ && $1 == n { print $2 " " $3; exit }' /etc/boot-orchestrator/defer-priority.list 2>/dev/null)
	gap=$(printf '%s' "$prio" | awk '{ print $1 }')
	tmo=$(printf '%s' "$prio" | awk '{ print $2 }')
	case "$gap" in ''|*[!0-9]*) gap=4 ;; esac
	case "$tmo" in ''|*[!0-9]*) tmo=30 ;; esac
	stamp=$(date +%Y%m%d-%H%M%S)-$$
	cp -a "$defer" "/root/boot-logs/guard-defer.list.bak-$stamp" 2>/dev/null
	[ -f "$drop" ] && cp -a "$drop" "/root/boot-logs/guard-drop.list.bak-$stamp" 2>/dev/null
	if [ "$enabled" = 1 ]; then
		if [ "$was_deferred" != 1 ]; then
			printf '%s %s %s\n' "$name" "$gap" "$tmo" >> "$defer"
		fi
		if [ -f "$drop" ]; then
			tmp=$(mktemp /tmp/mg-drop.XXXXXX) || return 1
			awk -v n="$name" '$1 == n { next } { print }' "$drop" > "$tmp" || { rm -f "$tmp"; return 1; }
			mv "$tmp" "$drop" || { rm -f "$tmp"; return 1; }
			chmod 600 "$drop" 2>/dev/null
		fi
		mg_log "开机启动单项开启：$name（延后队列，gap=${gap}s timeout=${tmo}s）"
		echo "已开启 $name 的开机延后启动（下次开机生效）"
	else
		tmp=$(mktemp /tmp/mg-defer.XXXXXX) || return 1
		awk -v n="$name" '$1 == n { next } { print }' "$defer" > "$tmp" || { rm -f "$tmp"; return 1; }
		mv "$tmp" "$defer" || { rm -f "$tmp"; return 1; }
		chmod 644 "$defer" 2>/dev/null
		if [ -f "$drop" ]; then
			grep -qxF "$name" "$drop" 2>/dev/null || printf '%s\n' "$name" >> "$drop"
		else
			printf '%s\n' "$name" > "$drop"
			chmod 600 "$drop" 2>/dev/null
		fi
		mg_log "开机启动单项关闭：$name（移入 drop.list）"
		echo "已关闭 $name 的下次开机启动；当前正在运行的进程不会自动停止"
	fi
	return 0
}

resume_defer() {
	rm -f "$MG_STATE/manual-pause" "$MG_STATE/pause-defer"
	mg_log "手动续跑启动队列"
	[ -x /usr/sbin/boot-resume-defer.sh ] || { echo "找不到续跑脚本" >&2; return 1; }
	/usr/sbin/boot-resume-defer.sh
}

case "${1:-}" in
	set)
		[ $# -eq 3 ] || usage
		set_key "$2" "$3"
		;;
	service_toggle)
		[ $# -eq 3 ] || usage
		service_toggle "$2" "$3"
		;;
	drop_caches)
		sync
		echo 1 > /proc/sys/vm/drop_caches 2>/dev/null || { echo "释放页缓存失败" >&2; exit 1; }
		mg_log "手动回收页缓存"
		echo "已释放页缓存"
		;;
	pause_defer)
		touch "$MG_STATE/manual-pause" "$MG_STATE/pause-defer"
		mg_log "手动暂停启动队列"
		echo "已手动暂停启动队列；自动续跑已暂停，直到手动续跑或关闭守护狗总开关。"
		;;
	resume_defer)
		resume_defer
		;;
	restart_daemon)
		mg_log "手动重启内存守护狗"
		/etc/init.d/memory-guard restart >/dev/null 2>&1 || { echo "守护狗重启失败" >&2; exit 1; }
		;;
	apply_config)
		mg_load_config
		mg_log "配置已重新加载"
		;;
	prune_missing_defer)
		prune_missing_defer
		;;
	optimize_memory)
		optimize_memory
		;;
	optimize_boot)
		optimize_boot
		;;
	optimize_watchdog)
		optimize_watchdog
		;;
	optimize_all)
		optimize_all
		;;
	*)
		usage
		;;
esac
