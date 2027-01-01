#!/bin/sh
# =============================================================================
# 路由器最小化开机编排 + 守护狗（QWRT 25.12.2 / procd）
#
# 固定顺序：
#   1. WiFi 就绪
#   2. Wan10010 / Wan10086 PPPoE 拨号成功
#   3. mwan3 双线在线 + 延迟加权调度 + balanced 策略链
#   4. Cloudflare 隧道注册（+ x55proxy 等隧道相关）
#   5. DSH 面板 :3210
#   6. OpenBox 内核 7853/7891（redirect 时额外 7892）+ OpenBox 面板 + 拦截/智能分流/Tailscale 管控面板
#   7. 以上全部就绪后才启动 cron，然后按 defer.list 逐个启动软件包 / Docker
#   8. 进入守护狗：只修复核心链路与面板，不主动拉起用户软件
#
# 所有阶段幂等；procd 负责保活，脚本被杀后自动重跑（已完成阶段会跳过）。
# 日志：/root/boot-logs/boot-<btime>.log，latest.log 为软链。
# =============================================================================

STATE=/var/run/boot-orchestrator
CFG=/etc/boot-orchestrator
LOGDIR=/root/boot-logs
mkdir -p "$STATE" "$CFG" "$LOGDIR"

# Memory-aware boot gate, shared with /usr/lib/memory-guard and its panel.
[ -r /etc/memory-guard/config ] && . /etc/memory-guard/config
DEFER_MIN_MB=${DEFER_MIN_MB:-200}
SWAP_MIN_MB=${SWAP_MIN_MB:-80}
MAX_LOAD=${MAX_LOAD:-6}

BT=$(awk '/^btime/{print $2}' /proc/stat 2>/dev/null)
[ -n "$BT" ] || BT=$(date +%s)
LOG="$LOGDIR/boot-$BT.log"
ln -sfn "$LOG" "$LOGDIR/latest.log"
# 只保留最近 20 次开机日志
ls -1t "$LOGDIR"/boot-*.log 2>/dev/null | sed -n '21,$p' | while read -r f; do rm -f "$f"; done

# 单实例锁（fd 不会被子进程继承：启动命令统一用 timeout，不 exec 常驻）
exec 9>"$STATE/lock"
if ! flock -n 9; then
	echo "boot-orchestrator: another instance is running" >&2
	exit 0
fi

exec >>"$LOG" 2>&1

uptime_s() { cut -d. -f1 /proc/uptime 2>/dev/null; }
log() {
	printf '[%s +%ss] %s\n' "$(date '+%F %T')" "$(uptime_s)" "$*"
	logger -t bootd "$*" 2>/dev/null
}
svc_running() { ubus call service list "{\"name\":\"$1\"}" 2>/dev/null | grep -q '"running": *true'; }
port_listen() { netstat -tln 2>/dev/null | grep -q ":$1 "; }
pid_running() { pgrep -f "$1" >/dev/null 2>&1; }
wan_ip() { ip -4 -o addr show "pppoe-$1" 2>/dev/null | grep -q 'inet '; }
wifi_ssids() { iw dev 2>/dev/null | grep -c 'ssid'; }
wifi_expected_ap() {
	local n=0 iface
	for iface in $(uci -q show wireless 2>/dev/null | sed -n 's/^wireless\.\([^.]*\)=wifi-iface$/\1/p'); do
		[ "$(uci -q get "wireless.$iface.mode")" = "ap" ] || continue
		[ "$(uci -q get "wireless.$iface.disabled")" = "1" ] && continue
		n=$((n + 1))
	done
	echo "$n"
}
wifi_ok() {
	local expected current
	expected=$(wifi_expected_ap)
	[ "$expected" -le 0 ] && return 0
	current=$(wifi_ssids)
	[ "$current" -ge "$expected" ]
}
mwan_online() { mwan3 status 2>/dev/null | grep -q " $1 is online"; }
cf_ready() {
	pid_running 'cloudflared tunnel' &&
		tail -n 500 /var/log/cloudflared.log 2>/dev/null | grep -q 'Registered tunnel connection'
}
dsh_ready() { port_listen 3210; }
ob_ready() {
	(pid_running '/opt/open-box/bin/sing-box' || pid_running '/opt/open-box/bin/mihomo') &&
		port_listen 7853 && port_listen 7891
}
ts_ready() { /usr/sbin/tailscale status --json 2>/dev/null | grep -q '"BackendState": *"Running"'; }
panel_port() {
	local p
	p=$(cat /opt/open-box/data/panel-port 2>/dev/null | tr -dc '0-9')
	[ -n "$p" ] || p=2026
	echo "$p"
}

wait_for() { # 描述 超时秒 检测函数 [参数...]
	local desc="$1" tmo="$2" i=0
	shift 2
	while [ "$i" -lt "$tmo" ]; do
		if "$@"; then
			log "  [OK] $desc (+${i}s)"
			return 0
		fi
		sleep 2 9>&-
		i=$((i + 2))
	done
	log "  [FAIL] $desc 超时 (${tmo}s)"
	return 1
}

try_start() { # 服务名 [超时秒]
	local n="$1" tmo="${2:-30}" t0 rc
	[ -x "/etc/init.d/$n" ] || {
		log "  [skip] $n: init 脚本不存在"
		return 1
	}
	t0=$(uptime_s)
	# Close the orchestrator lock fd before a service can fork a long-lived
	# daemon, otherwise a daemon can keep the lock after this instance exits
	# and procd will respawn-loop with "another instance is running".
	timeout "$tmo" "/etc/init.d/$n" start >/dev/null 2>&1 9>&-
	rc=$?
	log "  [start] $n rc=$rc ($(( $(uptime_s) - t0 ))s)"
	return $rc
}

resources_ok() {
	local load mem swap
	load=$(cut -d' ' -f1 /proc/loadavg 2>/dev/null)
	mem=$(awk '/^MemAvailable:/{print int($2/1024)}' /proc/meminfo 2>/dev/null)
	swap=$(awk '/^SwapFree:/{print int($2/1024)}' /proc/meminfo 2>/dev/null)
	awk -v l="${load:-99}" -v m="${mem:-0}" -v s="${swap:-0}" \
		-v lm="${MAX_LOAD:-6}" -v mm="${DEFER_MIN_MB:-200}" -v sm="${SWAP_MIN_MB:-80}" \
		'BEGIN{exit !(l < lm && m > mm && s > sm)}'
}

wait_resources() {
	local n=0 mem swap
	while [ "$n" -lt 40 ]; do
		if [ -f /var/run/dsh-guard/pause-heavy ] || [ -f /var/run/memory-guard/pause-defer ]; then
			[ "$n" -eq 0 ] && log "  [guard] 低内存/重任务闸门存在，暂缓启动软件包"
		elif resources_ok; then
			return 0
		else
			mem=$(awk '/^MemAvailable:/{print int($2/1024)}' /proc/meminfo 2>/dev/null)
			swap=$(awk '/^SwapFree:/{print int($2/1024)}' /proc/meminfo 2>/dev/null)
			[ "$n" -eq 0 ] && log "  [guard] 资源偏高，暂缓启动：MemAvailable=${mem}MB SwapFree=${swap}MB load=$(cut -d' ' -f1 /proc/loadavg)（门槛：内存>${DEFER_MIN_MB}MB swap>${SWAP_MIN_MB}MB load<${MAX_LOAD}）"
		fi
		sleep 15 9>&-
		n=$((n + 1))
	done
	log "  [guard] 资源持续不足，暂停软件包队列（已完成的服务不会重复）"
	return 1
}

log "=============================================================="
log "开机编排开始：boot_epoch=$BT  kernel=$(uname -r)"
log "内存门槛：DEFER_MIN_MB=${DEFER_MIN_MB} SWAP_MIN_MB=${SWAP_MIN_MB} MAX_LOAD=${MAX_LOAD}"
log "cmdline: $(cat /proc/cmdline 2>/dev/null)"

# 管理入口优先：uhttpd(:8080) 与 nginx(:80/:443) 不依赖 WAN/WiFi，
# 正常情况下已由 S50/S60 启动；这里兜底，避免 S* 链接被重装或主题覆盖后
# 拖到阶段 7 才恢复，导致重启后数分钟打不开 LuCI。
for svc in uhttpd nginx; do
	svc_running "$svc" || try_start "$svc" 20
done

CORE_DONE="$STATE/core-done"
PANELS_DONE="$STATE/panels-done"

# =============================================================================
# 阶段 1-6：核心链路 + 面板
# =============================================================================
if [ ! -f "$CORE_DONE" ]; then

	# ---------- 1. WiFi ----------
	log "---------- 阶段 1/6：WiFi ----------"
	i=0
	partial=0
	partial_logged=0
	while [ "$i" -lt 60 ]; do
		wifi_ok && break
		cur=$(wifi_ssids)
		exp=$(wifi_expected_ap)
		if [ "$cur" -gt 0 ]; then
			partial=$((partial + 1))
			if [ "$partial" -ge 15 ]; then
				log "  [WARN] WiFi 仅 $cur/$exp 个 SSID 就绪，已等待 30s，继续后续阶段"
				break
			fi
			if [ "$i" -eq 10 ] && [ "$partial_logged" -eq 0 ]; then
				log "  WiFi 部分就绪：$cur/$exp 个 SSID，继续等待剩余射频"
				partial_logged=1
			fi
		elif [ "$i" -eq 10 ]; then
			log "  WiFi 尚无 SSID（0/$exp），执行 wifi up"
			timeout 60 wifi up >/dev/null 2>&1
		fi
		sleep 2 9>&-
		i=$((i + 1))
	done
	cur=$(wifi_ssids)
	exp=$(wifi_expected_ap)
	if wifi_ok; then
		log "  [OK] WiFi 就绪：$cur/$exp 个 SSID"
	else
		log "  [WARN] WiFi 仅 $cur/$exp 个 SSID 就绪，继续后续阶段"
	fi

	# ---------- 2. WAN 拨号 ----------
	log "---------- 阶段 2/6：WAN 拨号 ----------"
	i=0
	while [ "$i" -lt 180 ]; do
		if wan_ip Wan10010 && wan_ip Wan10086; then break; fi
		case "$i" in
		20|80)
			wan_ip Wan10010 || { log "  Wan10010 未上线，交限次重拨"; /usr/sbin/wan-retry.sh attempt Wan10010; }
			wan_ip Wan10086 || { log "  Wan10086 未上线，交限次重拨"; /usr/sbin/wan-retry.sh attempt Wan10086; }
			;;
		esac
		sleep 2 9>&-
		i=$((i + 2))
	done
	wan_ip Wan10010 && log "  [OK] Wan10010 拨号成功" || log "  [WARN] Wan10010 未拨号成功"
	wan_ip Wan10086 && log "  [OK] Wan10086 拨号成功" || log "  [WARN] Wan10086 未拨号成功"

	# ---------- 3. 负载均衡 ----------
	log "---------- 阶段 3/6：负载均衡 ----------"
	if ! svc_running mwan3; then
		log "  mwan3 未运行，启动"
		try_start mwan3 30
	fi
	i=0
	while [ "$i" -lt 90 ]; do
		if mwan_online Wan10010 && mwan_online Wan10086; then break; fi
		if [ "$i" -eq 30 ]; then
			wan_ip Wan10010 || /usr/sbin/wan-retry.sh attempt Wan10010 >/dev/null 2>&1
			wan_ip Wan10086 || /usr/sbin/wan-retry.sh attempt Wan10086 >/dev/null 2>&1
		fi
		sleep 2 9>&-
		i=$((i + 2))
	done
	log "  mwan3 在线接口数：$(mwan3 status 2>/dev/null | grep -c 'is online')"
	if [ -x /usr/bin/wan-scheduler.sh ]; then
		timeout 90 /usr/bin/wan-scheduler.sh --setup-routes >/dev/null 2>&1 9>&-
		timeout 90 /usr/bin/wan-scheduler.sh >/dev/null 2>&1 9>&-
		log "  三线调度：$(head -c 320 /var/run/wan-scheduler.json 2>/dev/null)"
	fi
	if iptables -t mangle -S mwan3_policy_balanced 2>/dev/null | grep -q 'MARK --set-xmark 0x'; then
		log "  [OK] mwan3 balanced 策略链已建立"
	else
		log "  [WARN] mwan3 balanced 策略链未建立"
	fi
	# 负载均衡已可用：先写 core-ready 标记，但不启动 cron（避免 ob-* 抢跑打断面板启动）
	touch "$STATE/core-ready"

	# ---------- 4. Cloudflare 隧道 ----------
	log "---------- 阶段 4/6：Cloudflare 隧道 ----------"
	if ! pid_running 'cloudflared tunnel'; then
		try_start cloudflared 30
	fi
	wait_for "CF 隧道注册" 90 cf_ready
	# CF 隧道相关：5G 面板本地反代（供隧道使用）
	if [ -x /etc/init.d/x55proxy ] && ! svc_running x55proxy; then
		try_start x55proxy 20
	fi

	# ---------- 5. DSH 面板 ----------
	log "---------- 阶段 5/6：DSH 面板 ----------"
	if ! svc_running dsh-web; then
		try_start dsh-web 30
	fi
	wait_for "DSH 面板 :3210" 180 dsh_ready
	if [ -s /var/run/dsh-web.url ]; then
		log "  DSH URL：$(cat /var/run/dsh-web.url)"
	else
		log "  [WARN] DSH URL 文件尚未生成（端口已就绪）"
	fi

	# ---------- 6. OpenBox ----------
	log "---------- 阶段 6/6：OpenBox ----------"
	# 先确保 redirect 防火墙守护在跑：7892 存在才启用 redirect，缺失时必须撤掉旧跳转。
	if ! svc_running redirect-firewall-guard; then
		try_start redirect-firewall-guard 10
	fi
	timeout 240 /usr/bin/ob-boot-start.sh >/dev/null 2>&1 9>&-
	log "  ob-boot-start rc=$?"
	wait_for "OpenBox 内核 7853/7891" 60 ob_ready
	if ! svc_running openbox-panel; then
		try_start openbox-panel 30
	fi
	PP=$(panel_port)
	wait_for "OpenBox 面板 :$PP" 60 port_listen "$PP"
	# 面板启动可能按数据库设置改写 config.json；再次确认内核未被打断
	sleep 3 9>&-
	if ! ob_ready; then
		log "  [WARN] 面板启动后内核端口异常，重跑 ob-boot-start 自愈"
		timeout 240 /usr/bin/ob-boot-start.sh >/dev/null 2>&1 9>&-
		wait_for "OpenBox 内核恢复" 60 ob_ready
	fi
	log "  [OK] OpenBox 内核与面板就绪"

	# ---------- 6.5 管控面板 ----------
	# 这些服务不在 core.list，开机 S* 链接会被 boot-enforce 删除；以前只靠
	# privacy-panel 被内存守护狗延后拉起、smart-proxy 根本没有兜底，导致
	# 重启/断电后智能分流面板长期不启动。这里和 OpenBox 面板一起作为核心
	# 面板显式拉起，保证 /var/run/splm-sso.token、3037、18090 在开机早期就绪。
	log "---------- 阶段 6.5：拦截控制 / 智能分流 / Tailscale 管理面板 ----------"
	if ! svc_running privacy-panel; then
		try_start privacy-panel 30
	fi
	if ! svc_running privacy-video-dns; then
		try_start privacy-video-dns 20
	fi
	if ! svc_running smart-proxy; then
		try_start smart-proxy 30
	fi
	wait_for "拦截控制面板服务" 30 svc_running privacy-panel
	wait_for "智能分流面板 :3037" 30 port_listen 3037
	# Tailscale 节点：开机早期就拉起，保证 v6-panel / Tailscale 卡片和
	# 私有访问入口在开机后可用。登录态保存在 /etc/tailscale/tailscaled.state。
	if ! svc_running tailscale; then
		try_start tailscale 30
	fi
	wait_for "Tailscale 服务" 30 svc_running tailscale
	wait_for "Tailscale 已连接" 20 ts_ready
	if ! svc_running v6-panel; then
		try_start v6-panel 30
	fi
	wait_for "Tailscale 管理面板 :18090" 30 port_listen 18090
	[ -x /usr/sbin/tailscale-panel-guard.sh ] && /usr/sbin/tailscale-panel-guard.sh >/dev/null 2>&1
	log "  [OK] 管控面板就绪（拦截控制 / 智能分流 / Tailscale / Tailscale 管理面板）"

	touch "$STATE/done"
	touch "$PANELS_DONE"
	# 面板全部就绪后才放行 cron：wan-scheduler / ob-config-watch / ob-health 不会抢跑
	log "  cron 放行（此前定时任务全部暂停）"
	try_start cron 10
	touch "$CORE_DONE"
	log "核心链路与面板全部就绪"
else
	log "核心链路已完成（core-done 存在），跳过阶段 1-6"
	# 若 cron 因异常未启动，这里补上
	svc_running cron || try_start cron 10
fi

# 守护狗：核心链路与面板就绪后立即启动，软件包逐个启动期间也持续看护
if ! svc_running boot-watchdog; then
	try_start boot-watchdog 10
fi
touch "$STATE/watchdog-on"

# =============================================================================
# 阶段 7：逐个启动软件包 / Docker
# =============================================================================
if [ ! -f "$STATE/defer-done" ]; then
	log "---------- 阶段 7：逐个启动软件包 ----------"
	paused=0
	if [ -s "$CFG/defer.list" ]; then
		while read -r name gap tmo; do
			case "$name" in ''|\#*) continue ;; esac
			[ -f "$STATE/started-$name" ] && continue
			[ -x "/etc/init.d/$name" ] || {
				log "  [skip] $name: init 脚本不存在"
				continue
			}
			if ! wait_resources; then
				paused=1
				break
			fi
			t0=$(uptime_s)
			timeout "${tmo:-60}" "/etc/init.d/$name" start >/dev/null 2>&1 9>&-
			rc=$?
			log "  [defer] $name rc=$rc ($(( $(uptime_s) - t0 ))s)"
			[ "$rc" -eq 0 ] && touch "$STATE/started-$name"
			if [ "$name" = "dockerd" ]; then
				sleep 8 9>&-
				log "  [docker] $(docker ps --format '{{.Names}}' 2>/dev/null | tr '\n' ' ')"
			fi
			sleep "${gap:-8}" 9>&-
		done < "$CFG/defer.list"
		if [ "$paused" = "0" ]; then
			# 第二轮：只补启动第一轮失败的服务（例如依赖 dockerd 的管理面板）
			while read -r name gap tmo; do
				case "$name" in ''|\#*) continue ;; esac
				[ -f "$STATE/started-$name" ] && continue
				[ -x "/etc/init.d/$name" ] || continue
				log "  [retry] $name 首轮未成功，重试"
				timeout "${tmo:-60}" "/etc/init.d/$name" start >/dev/null 2>&1 9>&-
				rc=$?
				[ "$rc" -eq 0 ] && touch "$STATE/started-$name"
				log "  [retry] $name rc=$rc"
				sleep 3 9>&-
			done < "$CFG/defer.list"
		fi
	else
		log "  defer.list 为空，无软件包需要延后启动"
	fi
	if [ "$paused" = "0" ]; then
		rm -f "$STATE/defer-paused"
		touch "$STATE/defer-done"
		log "软件包逐个启动完成"
	else
		touch "$STATE/defer-paused"
		log "软件包队列已暂停（资源不足）；恢复：/usr/sbin/boot-resume-defer.sh"
	fi
else
	log "软件包队列已完成（defer-done 存在），跳过"
fi

# =============================================================================

# =============================================================================
# 阶段 7.5：Docker/Portainer 兜底
# 队列因资源暂停或 dockerd 启动失败时，仍保证 Portainer 面板最终可用。
# =============================================================================
if [ -x /usr/sbin/docker-ensure.sh ]; then
	log "---------- 阶段 7.5：Docker/Portainer 兜底 ----------"
	/usr/sbin/docker-ensure.sh 9>&-
	rc=$?
	log "  [docker] docker-ensure rc=$rc"
fi

# =============================================================================
# 阶段 8：编排完成，守护狗独立运行
# =============================================================================
log "---------- 阶段 8：编排完成 ----------"
if ! svc_running boot-watchdog; then
	log "  [WARN] 守护狗未运行，重试启动"
	try_start boot-watchdog 10
fi
touch "$STATE/all-done"
log "开机编排全部完成；守护狗接管核心链路看护。"
# 保持进程存活，避免 procd 反复重启（守护狗是独立 procd 服务）
exec sleep 86400
