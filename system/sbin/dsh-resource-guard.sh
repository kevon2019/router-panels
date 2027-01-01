#!/bin/sh
# =============================================================================
# DSH 资源守护狗 + 黑匣子
#
# 背景：14:04 / 18:19 / 18:37 / 18:55 的复位不是 agent 执行了 reboot，而是
# 重负载（iStore 批量安装 + 并发 docker pull + 容器 + 众多守护）把 1.8GB 内存
# 和 890MB zram swap 打满（swap 99%，swappiness=100），procd 喂不动 /dev/watchdog，
# 硬件看门狗复位。日志在 tmpfs，复位后看不到现场。
#
# 本脚本做四件事：
#   1) 黑匣子：每 10 秒把 load / MemAvailable / SwapFree / Dirty / Top RSS 写进
#      /root/boot-logs/blackbox.log（overlay 持久化）。下次复位后能看到最后现场。
#   2) 预留内存：把 vm.min_free_kbytes 提到 32MB，降低 procd 被饿死的概率。
#   3) 紧急刹车：MemAvailable < 80MB 或 SwapFree < 25MB 时，只杀可重启的重任务
#      （docker pull/create/run、install-batch.sh、pull*.sh），不碰 opkg/核心服务，
#      避免半截写坏包数据库。
#   4) DSH Web 无响应守护：每 10 秒探测一次 /api/health；连续多次拿不到任何
#      HTTP 响应时重启 dsh-web。开机编排未完成、升级/重启锁被占用时跳过。
# =============================================================================
LOG=/root/boot-logs/resource-guard.log
BLACK=/root/boot-logs/blackbox.log
GUARD=/var/run/dsh-guard
mkdir -p /root/boot-logs "$GUARD"
exec 8>/var/run/resource-guard.lock
flock -n 8 || exit 0

rotate_log() {
	sz=$(wc -c < "$LOG" 2>/dev/null || echo 0)
	if [ "${sz:-0}" -gt 2097152 ]; then
		tail -c 1048576 "$LOG" > "$LOG.tmp" 2>/dev/null && mv "$LOG.tmp" "$LOG"
	fi
}
rotate_log
exec >>"$LOG" 2>&1

log() { printf '[%s +%ss] %s\n' "$(date '+%F %T')" "$(cut -d. -f1 /proc/uptime 2>/dev/null)" "$*"; }
mem_avail() { awk '/^MemAvailable:/{print int($2/1024)}' /proc/meminfo 2>/dev/null; }
swap_free() { awk '/^SwapFree:/{print int($2/1024)}' /proc/meminfo 2>/dev/null; }
dirty() { awk '/^Dirty:/{print $2}' /proc/meminfo 2>/dev/null; }
loads() { cut -d' ' -f1-3 /proc/loadavg 2>/dev/null; }
boot_epoch() { awk '/^btime/{print $2}' /proc/stat 2>/dev/null; }

top_rss() {
	# DSH local patch (2026-12-31): this ran once every 10s and forked
	# awk+tr+cut for every PID (~1000 forks per sample).  Under memory
	# pressure those forks become I/O-bound and inflate load to 20-40.
	# One awk pass over /proc/*/status + cmdline for the Top 6 only.
	awk '
	FNR == 1 {
		if (p != "" && rss != "") print rss " " p
		p = ""; rss = ""
		n = split(FILENAME, a, "/"); p = a[n-1]
	}
	/^VmRSS:/ { rss = $2 }
	END { if (p != "" && rss != "") print rss " " p }
	' /proc/[0-9]*/status 2>/dev/null |
	sort -nr | head -6 |
	while read -r rss pid; do
		[ -n "$rss" ] || continue
		cmd=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | cut -c1-70)
		[ -n "$cmd" ] && printf '%s %s %s\n' "$rss" "$pid" "$cmd"
	done | tr '\n' ';'
}

# DSH Web 无响应自动重启配置
DSH_HEALTH_URL=${DSH_HEALTH_URL:-http://192.168.1.254:3210/api/health}
DSH_HEALTH_TIMEOUT=${DSH_HEALTH_TIMEOUT:-5}
DSH_FAIL_LIMIT=${DSH_FAIL_LIMIT:-4}
DSH_RESTART_COOLDOWN=${DSH_RESTART_COOLDOWN:-300}
DSH_FAIL_COUNT=0
DSH_LAST_RESTART=0

# 升级/每日重启期间会占住 /var/run/dsh-upgrade.lock；此时不要插手。
dsh_upgrade_busy() {
	exec 9>>/var/run/dsh-upgrade.lock 2>/dev/null || return 0
	if flock -n 9 2>/dev/null; then
		flock -u 9 2>/dev/null
		return 1
	fi
	return 0
}

dsh_health_code() {
	/usr/bin/curl -sS -o /dev/null -m "$DSH_HEALTH_TIMEOUT" \
		-w '%{http_code}' "$DSH_HEALTH_URL" 2>/dev/null
}

# 预留 32MB 给内核/procd，避免极端情况下喂不动硬件看门狗
[ -w /proc/sys/vm/min_free_kbytes ] && echo 32768 > /proc/sys/vm/min_free_kbytes 2>/dev/null

log "资源守护狗启动：boot_epoch=$(boot_epoch) MemAvailable=$(mem_avail)MB SwapFree=$(swap_free)MB load=$(loads)"
log "DSH 健康守护：url=$DSH_HEALTH_URL timeout=${DSH_HEALTH_TIMEOUT}s fail_limit=$DSH_FAIL_LIMIT cooldown=${DSH_RESTART_COOLDOWN}s"
printf '[%s +%ss] === BOOT epoch=%s ===\n' "$(date '+%F %T')" "$(cut -d. -f1 /proc/uptime)" "$(boot_epoch)" >> "$BLACK"

n=0
while :; do
	m=$(mem_avail); s=$(swap_free); d=$(dirty); l=$(loads)
	[ -n "$m" ] || m=0
	[ -n "$s" ] || s=0
	[ -n "$d" ] || d=0
	printf '[%s +%ss] load=%s memavail=%sMB swapfree=%sMB dirty=%sKB top=%s\n' \
		"$(date '+%F %T')" "$(cut -d. -f1 /proc/uptime)" "$l" "$m" "$s" "$d" "$(top_rss)" >> "$BLACK"

	# 黑匣子限 2MB，超了留最近 1MB
	if [ "$(wc -c < "$BLACK" 2>/dev/null || echo 0)" -gt 2097152 ]; then
		tail -c 1048576 "$BLACK" > "$BLACK.tmp" 2>/dev/null && mv "$BLACK.tmp" "$BLACK"
	fi

	# 每分钟附一段 dmesg 尾部，便于关联 USB/IO/看门狗事件
	n=$((n + 1))
	if [ $((n % 6)) -eq 0 ]; then
		rotate_log
		printf '[%s] dmesg: %s\n' "$(date '+%F %T')" "$(dmesg 2>/dev/null | tail -4 | tr '\n' ' ')" >> "$BLACK"
	fi

	# 低内存时给 DSH 重任务闸门一个“暂停”标志；恢复后自动解除
	if [ "$m" -lt 120 ] || [ "$s" -lt 40 ]; then
		if [ ! -f "$GUARD/pause-heavy" ]; then
			touch "$GUARD/pause-heavy"
			log "PAUSE heavy tasks: MemAvailable=${m}MB SwapFree=${s}MB"
		fi
	else
		if [ -f "$GUARD/pause-heavy" ]; then
			rm -f "$GUARD/pause-heavy"
			log "RESUME heavy tasks: MemAvailable=${m}MB SwapFree=${s}MB"
		fi
	fi

	if [ "$m" -lt 80 ] || [ "$s" -lt 25 ]; then
		log "CRITICAL: MemAvailable=${m}MB SwapFree=${s}MB load=${l} —— 启动紧急刹车"
		log "Top RSS: $(top_rss)"
		log "dmesg: $(dmesg 2>/dev/null | tail -6 | tr '\n' ' ')"
		# 只杀可重启的重任务；不杀 opkg/is-opkg，避免包数据库半截损坏
		for p in /proc/[0-9]*; do
			[ -r "$p/cmdline" ] || continue
			pid=${p#/proc/}
			[ "$pid" = "$$" ] && continue
			cmd=$(tr '\0' ' ' < "$p/cmdline" 2>/dev/null) || continue
			case "$cmd" in
				"bash -c "*|"sh -c "*|*"/mnt/apps/dsh/bin/docker"*|*"/usr/sbin/dsh-preflight.sh"*|*"dsh-resource-guard.sh"*) continue ;;
				*"docker pull"*|*"docker create"*|*"docker run"*|*"install-batch.sh"*|*"pull"[0-9]*".sh"*|*"pull.sh"*)
					log "紧急刹车 SIGTERM pid=$pid: $(echo "$cmd" | cut -c1-120)"
					kill -TERM "$pid" 2>/dev/null
					;;
			esac
		done
		sleep 3
		for p in /proc/[0-9]*; do
			[ -r "$p/cmdline" ] || continue
			pid=${p#/proc/}
			cmd=$(tr '\0' ' ' < "$p/cmdline" 2>/dev/null) || continue
			case "$cmd" in
				"bash -c "*|"sh -c "*|*"/mnt/apps/dsh/bin/docker"*|*"/usr/sbin/dsh-preflight.sh"*|*"dsh-resource-guard.sh"*) continue ;;
				*"docker pull"*|*"docker create"*|*"docker run"*|*"install-batch.sh"*|*"pull"[0-9]*".sh"*|*"pull.sh"*)
					log "紧急刹车 SIGKILL pid=$pid"
					kill -KILL "$pid" 2>/dev/null
					;;
			esac
		done
		sync
	fi

	# DSH Web：连续拿不到任何 HTTP 响应时自动重启（401/403/404 也算有响应）
	if [ -f /var/run/boot-orchestrator/panels-done ] &&
		ip -4 -o addr show br-lan 2>/dev/null | grep -q 'inet '; then
		if dsh_upgrade_busy; then
			if [ "$DSH_FAIL_COUNT" -ne 0 ]; then
				log "DSH 健康检查跳过：升级/重启锁正在使用中"
				DSH_FAIL_COUNT=0
			fi
		else
			dsh_code=$(dsh_health_code)
			case "$dsh_code" in
				''|000)
					DSH_FAIL_COUNT=$((DSH_FAIL_COUNT + 1))
					if [ "$DSH_FAIL_COUNT" -eq 1 ]; then
						log "DSH Web 健康检查失败（curl HTTP ${dsh_code:-000}），阈值 ${DSH_FAIL_LIMIT} 次"
					fi
					if [ "$DSH_FAIL_COUNT" -ge "$DSH_FAIL_LIMIT" ]; then
						now=$(date +%s)
						if [ $((now - DSH_LAST_RESTART)) -ge "$DSH_RESTART_COOLDOWN" ]; then
							log "DSH Web 连续 ${DSH_FAIL_COUNT} 次无响应，自动重启 dsh-web"
							logger -t dsh-health-guard "DSH Web unresponsive ${DSH_FAIL_COUNT} checks; restarting dsh-web" 2>/dev/null
							timeout 60 /etc/init.d/dsh-web restart >/dev/null 2>&1
							log "dsh-web restart rc=$?; 冷却 ${DSH_RESTART_COOLDOWN}s"
							DSH_LAST_RESTART=$now
							DSH_FAIL_COUNT=0
							sleep 5
						fi
					fi
					;;
				*)
					if [ "$DSH_FAIL_COUNT" -gt 0 ]; then
						log "DSH Web 健康恢复（curl HTTP $dsh_code）"
					fi
					DSH_FAIL_COUNT=0
					;;
			esac
		fi
	else
		# 开机编排未完成或 LAN 接口异常时，不把网络问题误判成 DSH 故障
		DSH_FAIL_COUNT=0
	fi

	sleep 10
done
