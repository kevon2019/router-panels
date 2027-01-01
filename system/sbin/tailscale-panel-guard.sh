#!/bin/sh
# Ensure the Tailscale daemon is logged in and the Tailscale panel (v6-panel)
# is running once any supported proxy engine is active. Intended to be called
# every minute from cron and once from boot-orchestrator stage 6.5.
PATH=/usr/sbin:/usr/bin:/sbin:/bin
STATE=/var/run/tailscale-panel-guard
LOG=/root/boot-logs/tailscale-panel-guard.log
mkdir -p "$STATE" /root/boot-logs
exec 9>/var/run/tailscale-panel-guard.lock
flock -n 9 || exit 0

if [ -f "$LOG" ] && [ "$(wc -c < "$LOG" 2>/dev/null || echo 0)" -gt 1048576 ]; then
	tail -c 524288 "$LOG" > "$LOG.tmp" 2>/dev/null && mv "$LOG.tmp" "$LOG"
fi
log() { printf '[%s] %s\n' "$(date '+%F %T')" "$*" >> "$LOG"; }
svc_running() { ubus call service list "{\"name\":\"$1\"}" 2>/dev/null | grep -q '"running": *true'; }
port_listen() { netstat -tln 2>/dev/null | grep -q ":$1 "; }
ts_state() {
	/usr/sbin/tailscale status --json 2>/dev/null |
		sed -n 's/.*"BackendState"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -1
}

# Which proxy engine is actually active? OpenBox is the currently configured
# engine; the other checks make the guard work if the user switches engines.
proxy_engine() {
	# OpenBox 可能工作在 redirect(7892) 或 TUN(无 7892)；7853 在两种模式下都存在。
	if svc_running openbox && { port_listen 7892 || port_listen 7853; }; then echo openbox; return 0; fi
	if svc_running openclash || pidof clash >/dev/null 2>&1; then echo openclash; return 0; fi
	if svc_running passwall; then echo passwall; return 0; fi
	if pidof xray >/dev/null 2>&1 || pidof v2ray >/dev/null 2>&1 || \
	   pidof trojan >/dev/null 2>&1 || pidof hysteria >/dev/null 2>&1; then
		echo passwall; return 0
	fi
	if svc_running shadowsocksr; then echo shadowsocksr; return 0; fi
	if pidof ssr-redir >/dev/null 2>&1 || pidof ssr-local >/dev/null 2>&1 || \
	   pidof ssr-tunnel >/dev/null 2>&1; then
		echo shadowsocksr; return 0
	fi
	return 1
}

ENGINE=$(proxy_engine) || exit 0
LAST_ENGINE=$(cat "$STATE/engine" 2>/dev/null)
if [ "$LAST_ENGINE" != "$ENGINE" ]; then
	log "检测到代理引擎已运行：$ENGINE"
	echo "$ENGINE" > "$STATE/engine"
fi

# Ensure Tailscale service.
if ! svc_running tailscale; then
	log "代理引擎 $ENGINE 已运行，Tailscale 服务未运行，启动"
	/etc/init.d/tailscale start >/dev/null 2>&1
	sleep 2
fi

ST=$(ts_state)
LAST_ST=$(cat "$STATE/tailscale.state" 2>/dev/null)
[ "$LAST_ST" != "$ST" ] && log "Tailscale 状态：${LAST_ST:-unknown} -> ${ST:-unknown}"
echo "${ST:-unknown}" > "$STATE/tailscale.state"

case "$ST" in
	Running)
		: ;;
	NeedsLogin)
		if [ -s /etc/tailscale/authkey ]; then
			log "Tailscale NeedsLogin，使用 /etc/tailscale/authkey 自动登录"
			/usr/sbin/tailscale up --auth-key=file:/etc/tailscale/authkey --timeout=20s \
				--hostname=QWRT --advertise-routes=192.168.1.0/24 --accept-dns=false >/dev/null 2>&1
		else
			log "Tailscale NeedsLogin：没有可用的 auth key，需人工网页登录；面板会显示登录入口"
		fi
		;;
	Stopped|NoState|"")
		log "Tailscale 状态=${ST:-unknown}，执行 tailscale up 恢复"
		/usr/sbin/tailscale up --timeout=15s \
			--hostname=QWRT --advertise-routes=192.168.1.0/24 --accept-dns=false >/dev/null 2>&1
		;;
	*)
		;;
esac

# DSH local patch (2026-12-31): a rebind under packet loss once moved the
# home DERP from Singapore to Helsinki/Nuremberg (224ms vs 78ms), which made
# all relayed subnet-route traffic lag badly.  Restart tailscaled when the
# home region leaves Asia; keep a cooldown so a persistent bad assignment
# cannot restart the service every minute.
home_derp() {
	/usr/sbin/tailscale status --json 2>/dev/null |
		sed -n 's/.*"Relay":[[:space:]]*"\([^"]*\)".*/\1/p' | head -1
}
if [ "${ST:-}" = "Running" ]; then
	HD=$(home_derp)
	case "$HD" in
		sin|tok) ;;
		"") ;;
		*)
			now=$(date +%s)
			last=$(cat "$STATE/derp-restart" 2>/dev/null || echo 0)
			case "$last" in ''|*[!0-9]*) last=0 ;; esac
			if [ $((now - last)) -ge 1800 ]; then
				log "Tailscale home DERP=${HD}，偏离亚洲节点，重启 tailscaled 重新选择"
				printf '%s\n' "$now" > "$STATE/derp-restart"
				/etc/init.d/tailscale restart >/dev/null 2>&1
				sleep 8
				ST=$(ts_state)
				log "Tailscale 重启后状态=${ST:-unknown} home DERP=$(home_derp)"
			fi
			;;
	esac
fi

# Ensure the Tailscale panel's Node service.
if ! svc_running v6-panel; then
	log "Tailscale 管理面板 v6-panel 未运行，启动"
	/etc/init.d/v6-panel start >/dev/null 2>&1
	sleep 2
fi
if ! port_listen 18090; then
	log "Tailscale 管理面板 :18090 未监听，继续由 v6-panel/procd 恢复"
fi

ST=$(ts_state)
printf '%s engine=%s tailscale=%s\n' "$(date '+%F %T')" "$ENGINE" "${ST:-unknown}" > "$STATE/status"
exit 0
