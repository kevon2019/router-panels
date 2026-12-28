#!/bin/sh
# =============================================================================
# 兜底：编排器迟迟没完成时，分两级恢复，避免和编排器抢时序。
#   600s 未 done  -> 先恢复管理入口（uhttpd + DSH 面板）
#   900s 仍未 done 且负载均衡已就绪 -> 再恢复 CF 隧道 + OpenBox
# 正常情况编排器会先写 done，本脚本直接退出。
# =============================================================================
STATE=/var/run/boot-orchestrator
LOG=/root/boot-logs/failsafe.log
mkdir -p "$STATE" /root/boot-logs

uptime_s() { cut -d. -f1 /proc/uptime 2>/dev/null; }
log() {
	printf '[%s +%ss] %s\n' "$(date '+%F %T')" "$(uptime_s)" "$*" >> "$LOG"
	logger -t boot-failsafe "$*" 2>/dev/null
}
svc_running() { ubus call service list "{\"name\":\"$1\"}" 2>/dev/null | grep -q '"running": *true'; }

start_svc() {
	local s="$1"
	if svc_running "$s"; then
		log "$s 已在运行"
		return 0
	fi
	timeout 60 /etc/init.d/"$s" start >/dev/null 2>&1
	log "$s 兜底启动 rc=$?"
}

# 恢复进行中：不要抢时序（完整恢复含 SHA/tar/数据解包，可能超过 600s）
[ -e /var/run/router-restore.inprogress ] && exit 0

# 第一级：等 600s
i=0
while [ "$i" -lt 120 ]; do
	[ -f "$STATE/done" ] && exit 0
	[ -e /var/run/router-restore.inprogress ] && exit 0
	sleep 5
	i=$((i + 1))
done

log "编排 600s 未完成，恢复管理入口"
start_svc uhttpd
start_svc dsh-web

# 第二级：再等 300s；只有负载均衡已就绪才动 CF/OpenBox
i=0
while [ "$i" -lt 60 ]; do
	[ -f "$STATE/done" ] && exit 0
	[ -e /var/run/router-restore.inprogress ] && exit 0
	sleep 5
	i=$((i + 1))
done
if [ ! -f "$STATE/core-ready" ]; then
	log "负载均衡仍未就绪，跳过 CF/OpenBox 兜底，交由编排器继续"
	exit 0
fi
log "编排 900s 仍未完成，恢复 CF 隧道与 OpenBox"
if ! pgrep -f 'cloudflared tunnel' >/dev/null 2>&1; then
	timeout 40 /etc/init.d/cloudflared start >/dev/null 2>&1
	log "cloudflared 兜底启动 rc=$?"
fi
if ! pgrep -f '/opt/open-box/bin/sing-box' >/dev/null 2>&1; then
	timeout 240 /usr/bin/ob-boot-start.sh >/dev/null 2>&1
	log "ob-boot-start 兜底执行 rc=$?"
fi
start_svc openbox-panel
start_svc privacy-panel
start_svc privacy-video-dns
start_svc smart-proxy
start_svc tailscale
start_svc v6-panel
start_svc cron
if [ -x /usr/sbin/docker-ensure.sh ]; then
	/usr/sbin/docker-ensure.sh
	log "docker-ensure 兜底 rc=$?"
fi
log "兜底完成"
