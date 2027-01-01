#!/bin/sh
# =============================================================================
# 核心链路守护狗（procd 独立服务）
# 只修复：WiFi 射频与信道 / LuCI 登录链路 / WAN 拨号 / mwan3 / CF 隧道 / DSH 面板 / OpenBox 内核与面板
# 不主动拉起用户软件（避免覆盖用户手动停止的状态）。
# =============================================================================
PATH=/usr/sbin:/usr/bin:/sbin:/bin
STATE=/var/run/boot-orchestrator
LOGDIR=/root/boot-logs
mkdir -p "$STATE" "$LOGDIR"
LOG="$LOGDIR/watchdog.log"
if [ -f "$LOG" ] && [ "$(wc -c < "$LOG" 2>/dev/null || echo 0)" -gt 1048576 ]; then
	tail -c 524288 "$LOG" > "$LOG.tmp" 2>/dev/null && mv "$LOG.tmp" "$LOG"
fi

# 单实例：阻塞等待上一个守护狗退出（procd 崩溃重启时不会出现双实例）
exec 8>"$STATE/watchdog.lock"
flock 8

exec >>"$LOG" 2>&1

uptime_s() { cut -d. -f1 /proc/uptime 2>/dev/null; }
log() {
	printf '[%s +%ss] %s\n' "$(date '+%F %T')" "$(uptime_s)" "$*"
	logger -t boot-wd "$*" 2>/dev/null
}
svc_running() { ubus call service list "{\"name\":\"$1\"}" 2>/dev/null | grep -q '"running": *true'; }
port_listen() { netstat -tln 2>/dev/null | grep -q ":$1 "; }
pid_running() { pgrep -f "$1" >/dev/null 2>&1; }
wan_ip() { ip -4 -o addr show "pppoe-$1" 2>/dev/null | grep -q 'inet '; }
wifi_ssid_up() { iw dev "$1" info 2>/dev/null | grep -q '^[[:space:]]*ssid '; }
wifi_chan_ok() {
	case "$1:$2" in
		wifi0:1|wifi0:2|wifi0:3|wifi0:4|wifi0:5|wifi0:6|wifi0:7|wifi0:8|wifi0:9|wifi0:10|wifi0:11) return 0 ;;
		wifi1:36|wifi1:40|wifi1:44|wifi1:48|wifi1:52|wifi1:56|wifi1:60|wifi1:64) return 0 ;;
		wifi2:100|wifi2:104|wifi2:108|wifi2:112|wifi2:116|wifi2:120|wifi2:124|wifi2:128|wifi2:132|wifi2:136|wifi2:140|wifi2:144|wifi2:149|wifi2:153|wifi2:157|wifi2:161|wifi2:165) return 0 ;;
	esac
	return 1
}
wifi_chan_safe() {
	case "$1:$2" in
		wifi0:*) return 0 ;;
		wifi1:36|wifi1:40|wifi1:44|wifi1:48) return 0 ;;
		wifi2:149|wifi2:153|wifi2:157|wifi2:161|wifi2:165) return 0 ;;
	esac
	return 1
}
# 逐射频校验：信道超出该射频硬件支持范围时立即改回安全值并拉起；
# 信道合法但 SSID 未就绪时，连续两个周期后只对这块射频执行 wifi up；
# DFS 信道可能仍在 CAC，避免反复重启干扰雷达检测。
wifi_check_one() {
	local radio="$1" iface="$2" def="$3" ch n file
	ch=$(uci -q get "wireless.$radio.channel" 2>/dev/null)
	if ! wifi_chan_ok "$radio" "$ch"; then
		log "$radio 当前信道 ${ch:-空} 不在该射频支持范围，修正为 $def"
		uci -q set "wireless.$radio.channel=$def"
		uci -q commit wireless 8>&-
		/usr/sbin/wifi-op.sh 180 nonblock /sbin/wifi up "$radio" >/dev/null 2>&1 8>&-
		rm -f "$STATE/wifi-fail-$radio" "$STATE/wifi-dfs-$radio"
		return
	fi
	if wifi_ssid_up "$iface"; then
		rm -f "$STATE/wifi-fail-$radio" "$STATE/wifi-dfs-$radio"
		return
	fi
	if ! wifi_chan_safe "$radio" "$ch"; then
		if [ ! -f "$STATE/wifi-dfs-$radio" ]; then
			log "$radio 在 DFS 信道 $ch 且 SSID 未就绪，可能 CAC 中，暂不重启"
			touch "$STATE/wifi-dfs-$radio"
		fi
		return
	fi
	file="$STATE/wifi-fail-$radio"
	n=0
	[ -f "$file" ] && n=$(cat "$file" 2>/dev/null || echo 0)
	n=$((n + 1))
	if [ "$n" -ge 2 ]; then
		log "$radio SSID 未就绪，执行 wifi up $radio"
		/usr/sbin/wifi-op.sh 180 nonblock /sbin/wifi up "$radio" >/dev/null 2>&1 8>&-
		n=0
	fi
	echo "$n" > "$file"
}
ob_ready() {
	(pid_running '/opt/open-box/bin/sing-box' || pid_running '/opt/open-box/bin/mihomo') &&
		port_listen 7853 && port_listen 7891
}
# 只校验当前配置，不生成/改写配置。启动前用它挡住“正在写配置/配置损坏”时
# 被自愈守护反复拉起。sing-box 用 check，mihomo 用 -t。
ob_conf_valid() {
	(
		OPENBOX_ROOT=/opt/open-box
		. "$OPENBOX_ROOT/openwrt/bin/openbox-kernel"
		openbox_kernel_ready || exit 1
		case "$OPENBOX_KERNEL" in
			mihomo) "$BIN" -t -f "$CONF" >/dev/null 2>&1 ;;
			*) "$BIN" check -c "$CONF" >/dev/null 2>&1 ;;
		esac
	)
}
DOCKER_LIST=/etc/docker-containers.list
docker_stack_ready() {
	[ -r "$DOCKER_LIST" ] || return 0
	running=$(timeout 10 /usr/bin/docker ps --format '{{.Names}}' 2>/dev/null)
	[ -n "$running" ] || return 1
	while IFS= read -r n; do
		case "$n" in ''|'#'*) continue;; esac
		printf '%s\n' "$running" | grep -qxF "$n" || return 1
	done < "$DOCKER_LIST"
	return 0
}
panel_port() {
	local p
	p=$(cat /opt/open-box/data/panel-port 2>/dev/null | tr -dc '0-9')
	[ -n "$p" ] || p=2026
	echo "$p"
}

LUCI_IP=$(uci -q get network.lan.ipaddr 2>/dev/null)
[ -n "$LUCI_IP" ] || LUCI_IP=192.168.1.254
LUCI_SECRET=/etc/boot-watchdog/luci.secret
LUCI_TMP="$STATE/luci-test"
(umask 077; mkdir -p "$LUCI_TMP")
chmod 700 "$LUCI_TMP" 2>/dev/null
LUCI_TEST_EVERY=2
login_secret_mtime=0
[ -r "$LUCI_SECRET" ] && login_secret_mtime=$(stat -c %Y "$LUCI_SECRET" 2>/dev/null || echo 0)

# 实际走一次 LuCI 登录表单（含会话创建与销毁），验证“登录提交”整条链路。
luci_login_test() {
	local code sid
	[ -r "$LUCI_SECRET" ] || return 2
	rm -f "$LUCI_TMP/jar" "$LUCI_TMP/body"
	code=$(curl -sS --max-time 20 -L --max-redirs 3 \
		-A 'boot-watchdog/luci-health' \
		-c "$LUCI_TMP/jar" -b "$LUCI_TMP/jar" \
		-H "Referer: http://$LUCI_IP/cgi-bin/luci/" \
		--data-urlencode "luci_username=router" \
		--data-urlencode "luci_password@$LUCI_SECRET" \
		-o "$LUCI_TMP/body" -w '%{http_code}' \
		"http://$LUCI_IP/cgi-bin/luci/" 2>/dev/null 8>&-)
	if [ "$code" = "200" ] && grep -q 'sysauth_sso' "$LUCI_TMP/jar" && \
		! grep -q 'luci_password' "$LUCI_TMP/body"; then
		sid=$(awk '$6=="sysauth_sso"{print $7}' "$LUCI_TMP/jar" 2>/dev/null | tail -n 1)
		[ -n "$sid" ] && ubus call session destroy "{\"ubus_rpc_session\":\"$sid\"}" >/dev/null 2>&1 8>&-
		rm -f "$LUCI_TMP/jar" "$LUCI_TMP/body"
		return 0
	fi
	rm -f "$LUCI_TMP/jar" "$LUCI_TMP/body"
	return 1
}

# 直连 uhttpd：只看 302 + sysauth_sso cookie，用于判断是 uhttpd 还是 nginx 层。
luci_direct_test() {
	local code sid
	[ -r "$LUCI_SECRET" ] || return 2
	rm -f "$LUCI_TMP/djar" "$LUCI_TMP/dbody"
	code=$(curl -sS --max-time 15 \
		-A 'boot-watchdog/luci-health' \
		-c "$LUCI_TMP/djar" -b "$LUCI_TMP/djar" \
		-H "Host: $LUCI_IP" -H "Referer: http://$LUCI_IP/cgi-bin/luci/" \
		--data-urlencode "luci_username=router" \
		--data-urlencode "luci_password@$LUCI_SECRET" \
		-o "$LUCI_TMP/dbody" -w '%{http_code}' \
		"http://127.0.0.1:8080/cgi-bin/luci/" 2>/dev/null 8>&-)
	if [ "$code" = "302" ] && grep -q 'sysauth_sso' "$LUCI_TMP/djar"; then
		sid=$(awk '$6=="sysauth_sso"{print $7}' "$LUCI_TMP/djar" 2>/dev/null | tail -n 1)
		[ -n "$sid" ] && ubus call session destroy "{\"ubus_rpc_session\":\"$sid\"}" >/dev/null 2>&1 8>&-
		rm -f "$LUCI_TMP/djar" "$LUCI_TMP/dbody"
		return 0
	fi
	rm -f "$LUCI_TMP/djar" "$LUCI_TMP/dbody"
	return 1
}

# 直接调用 rpcd 的 session 登录，区分“口令失效”和“session 服务故障”。
luci_ubus_login_test() {
	local pw out rc sid
	[ -r "$LUCI_SECRET" ] || return 2
	pw=$(cat "$LUCI_SECRET" 2>/dev/null)
	[ -n "$pw" ] || return 3
	pw=$(printf '%s' "$pw" | sed 's/\\/\\\\/g; s/"/\\"/g')
	out=$(ubus call session login "{\"username\":\"root\",\"password\":\"$pw\"}" 2>&1 8>&-); rc=$?
	unset pw
	if [ "$rc" = 0 ] && printf '%s' "$out" | grep -q 'ubus_rpc_session'; then
		sid=$(printf '%s' "$out" | jsonfilter -e '@.ubus_rpc_session' 2>/dev/null)
		[ -n "$sid" ] && ubus call session destroy "{\"ubus_rpc_session\":\"$sid\"}" >/dev/null 2>&1 8>&-
		return 0
	fi
	printf '%s' "$out" | grep -q 'Permission denied' && return 3
	return 1
}

luci_repair() {
	local rc
	log "LuCI 登录自检连续失败，开始分层修复"
	luci_ubus_login_test; rc=$?
	if [ "$rc" = 3 ]; then
		login_secret_bad=1
		login_secret_mtime=$(stat -c %Y "$LUCI_SECRET" 2>/dev/null || echo 0)
		log "root 口令与该文件不一致，跳过 Web 服务重启；更新 $LUCI_SECRET 后自动恢复"
		return
	fi
	[ "$rc" = 2 ] && return
	if [ "$rc" != 0 ]; then
		log "session 服务登录测试失败，重启 rpcd"
		timeout 30 /etc/init.d/rpcd restart >/dev/null 2>&1 8>&-
		sleep 2
		luci_login_test && return
		log "rpcd 重启后登录仍失败，下周期继续"
		return
	fi
	if luci_direct_test; then
		log "直连 uhttpd 登录正常，nginx 入口失败，重启 nginx"
		timeout 30 /etc/init.d/nginx restart >/dev/null 2>&1 8>&-
		sleep 2
		luci_login_test && return
		log "nginx 重启后登录仍失败，下周期继续"
		return
	fi
	log "直连 uhttpd 登录失败，重启 uhttpd"
	timeout 30 /etc/init.d/uhttpd restart >/dev/null 2>&1 8>&-
	sleep 2
	if luci_direct_test; then
		if luci_login_test; then return; fi
		log "uhttpd 直连已恢复，但 nginx 入口仍失败，重启 nginx"
		timeout 30 /etc/init.d/nginx restart >/dev/null 2>&1 8>&-
		sleep 2
		luci_login_test && return
	fi
	log "uhttpd 重启后仍失败，重启 rpcd 做最后兜底"
	timeout 30 /etc/init.d/rpcd restart >/dev/null 2>&1 8>&-
	sleep 3
	luci_login_test && return
	log "LuCI 登录链路修复失败，下周期继续"
}

# 等编排器把面板带起来再开始修复，避免抢时序
i=0
while [ ! -f "$STATE/panels-done" ] && [ "$i" -lt 360 ]; do
	sleep 5 8>&-
	i=$((i + 5))
done

log "守护狗启动（panels-done=$([ -f "$STATE/panels-done" ] && echo yes || echo no)）"
login_loop=0
login_f=0
login_secret_bad=0
login_nosecret=0
rpcd_f=0
uhttpd_f=0
nginx_f=0
f10=0
f86=0
cf_f=0
dsh_f=0
ob_f=0
guard_f=0
pan_f=0
smart_f=0
priv_f=0
docker_f=0
nexa_f=0

while :; do
	sleep 30 8>&-

	if pgrep -f '/usr/bin/wifi-channel-repair.sh' >/dev/null 2>&1; then
		: # 一键优化正在重载无线，跳过本周期，避免抢配置
	else
		wifi_check_one wifi0 ath0 6
		wifi_check_one wifi1 ath1 36
		wifi_check_one wifi2 ath2 149
	fi

	if pidof rpcd >/dev/null 2>&1; then
		rpcd_f=0
	else
		rpcd_f=$((rpcd_f + 1))
		if [ "$rpcd_f" -ge 2 ]; then
			log "rpcd 未运行，启动"
			timeout 30 /etc/init.d/rpcd start >/dev/null 2>&1 8>&-
			rpcd_f=0
		fi
	fi
	if pidof uhttpd >/dev/null 2>&1; then
		uhttpd_f=0
	else
		uhttpd_f=$((uhttpd_f + 1))
		if [ "$uhttpd_f" -ge 2 ]; then
			log "uhttpd 未运行，启动"
			timeout 30 /etc/init.d/uhttpd start >/dev/null 2>&1 8>&-
			uhttpd_f=0
		fi
	fi
	if pid_running 'nginx.*-c /etc/nginx/nginx.conf'; then
		nginx_f=0
	else
		nginx_f=$((nginx_f + 1))
		if [ "$nginx_f" -ge 2 ]; then
			log "主 nginx 未运行，启动"
			timeout 30 /etc/init.d/nginx start >/dev/null 2>&1 8>&-
			nginx_f=0
		fi
	fi

	if wan_ip Wan10010; then
		/usr/sbin/wan-retry.sh reset Wan10010 >/dev/null 2>&1 8>&-
		f10=0
	else
		f10=$((f10 + 1))
		if [ "$f10" -ge 2 ]; then
			if /usr/sbin/wan-retry.sh attempt Wan10010 >/dev/null 2>&1 8>&-; then
				log "Wan10010 掉线，交限次重拨处理（最多 5 次/10 分钟）"
			fi
			f10=0
		fi
	fi
	if wan_ip Wan10086; then
		/usr/sbin/wan-retry.sh reset Wan10086 >/dev/null 2>&1 8>&-
		f86=0
	else
		f86=$((f86 + 1))
		if [ "$f86" -ge 2 ]; then
			if /usr/sbin/wan-retry.sh attempt Wan10086 >/dev/null 2>&1 8>&-; then
				log "Wan10086 掉线，交限次重拨处理（最多 5 次/10 分钟）"
			fi
			f86=0
		fi
	fi

	if ! svc_running mwan3; then
		log "mwan3 未运行，启动"
		timeout 30 /etc/init.d/mwan3 start >/dev/null 2>&1 8>&-
	fi

	if pid_running 'cloudflared tunnel'; then
		cf_f=0
	else
		cf_f=$((cf_f + 1))
		if [ "$cf_f" -ge 2 ]; then
			log "CF 隧道掉线，重启"
			timeout 40 /etc/init.d/cloudflared restart >/dev/null 2>&1 8>&-
			cf_f=0
		fi
	fi

	# Docker/Portainer/常驻容器栈：守护狗在编排完成后兜底
	if pidof dockerd >/dev/null 2>&1 && port_listen 9000 && docker_stack_ready; then
		docker_f=0
	else
		docker_f=$((docker_f + 1))
		if [ "$docker_f" -ge 4 ] && [ -f "$STATE/all-done" ]; then
			log "Docker/Portainer/容器栈未就绪，执行 docker-ensure"
			timeout 300 /usr/sbin/docker-ensure.sh >/dev/null 2>&1 8>&-
			docker_f=0
		fi
	fi

	# NexaDesk 状态页与配套服务：开机后缺失时由 nexa-ensure 兜底恢复。
	if [ -f /var/run/nexa-signal.stopped ] || svc_running nexa-signal; then
		nexa_sig=1
	else
		nexa_sig=0
	fi
	if port_listen 8088 && svc_running nexa-status && svc_running nexa-status-collect && \
		svc_running nexa-ddns && svc_running nexa-signal-watchdog && [ "$nexa_sig" = 1 ]; then
		nexa_f=0
	else
		nexa_f=$((nexa_f + 1))
		if [ "$nexa_f" -ge 2 ] && [ -f "$STATE/all-done" ]; then
			log "NexaDesk 服务未就绪，执行 nexa-ensure"
			timeout 120 /usr/sbin/nexa-ensure.sh >/dev/null 2>&1 8>&-
			nexa_f=0
		fi
	fi

	if ! ( flock -n 9 ) 9>/var/run/dsh-swap.lock; then
		# DSH 正在换目录/回滚，别在窗口内抢启动错误版本
		dsh_f=0
	elif port_listen 3210; then
		dsh_f=0
	else
		dsh_f=$((dsh_f + 1))
		if [ "$dsh_f" -ge 3 ]; then
			log "DSH 面板未监听 :3210，启动"
			timeout 30 /etc/init.d/dsh-web start >/dev/null 2>&1 8>&-
			dsh_f=0
		fi
	fi

	# OpenBox 内核守护/配置回退已由用户取消（2026-12-24）：
	# 不再检测内核异常后自动运行 ob-boot-guard，避免版本升级或调整配置后被覆盖。
	# 2026-12-26 增加“仅可用性”自愈：内核进程/端口确实不在、且当前配置能通过内核
	# 自检时，只执行 /etc/init.d/openbox start，绝不重新生成配置或回退 GOOD。
	if ob_ready; then
		ob_f=0
	else
		ob_f=$((ob_f + 1))
		if [ "$ob_f" -ge 3 ]; then
			if ob_conf_valid; then
				log "OpenBox 内核未运行（进程/端口缺失），执行只启动不改配置的可用性自愈"
				echo "[$(date '+%F %T')] boot-wd: OpenBox 内核未运行，执行只启动不改配置的可用性自愈" >> /root/boot-logs/openbox-kernel-guard.log 2>/dev/null
				timeout 60 /etc/init.d/openbox start >/dev/null 2>&1 8>&-
			else
				log "OpenBox 内核未运行，但当前配置内核自检失败；跳过可用性自愈"
			fi
			ob_f=0
		fi
	fi
	# OpenBox 面板本身仍保活，仅用于管理界面/API。
	# redirect 防火墙与 7892 监听状态必须始终同步，否则面板切到 TUN 后会回 RST。
	if svc_running redirect-firewall-guard; then
		guard_f=0
	else
		guard_f=$((guard_f + 1))
		if [ "$guard_f" -ge 2 ]; then
			log "redirect 防火墙守护未运行，启动"
			timeout 30 /etc/init.d/redirect-firewall-guard start >/dev/null 2>&1 8>&-
			guard_f=0
		fi
	fi

	PP=$(panel_port)
	if port_listen "$PP"; then
		pan_f=0
	else
		pan_f=$((pan_f + 1))
		if [ "$pan_f" -ge 3 ]; then
			log "OpenBox 面板 :$PP 未监听，启动"
			timeout 30 /etc/init.d/openbox-panel start >/dev/null 2>&1 8>&-
			pan_f=0
		fi
	fi

	# 拦截控制面板：OpenBox/防火墙并发重载时，firewall.sh 可能因同名链竞争没把
	# PRIVACY_DNS / PRIVACY_RAW 的最后一条跳转挂上。连续两个周期缺失才重放，
	# 避免抢正在进行中的 firewall reload；firewall.sh 自己带 flock。
	priv_missing=0
	if [ -r /etc/privacy-panel/config ] && [ -x /usr/lib/privacy-panel/firewall.sh ]; then
		priv_lan=$(sed -n 's/^LAN_IF=//p' /etc/privacy-panel/config 2>/dev/null | head -n 1)
		[ -n "$priv_lan" ] || priv_lan=br-lan
		grep -q '^DNS_HIJACK=1' /etc/privacy-panel/config 2>/dev/null && \
			! iptables -t nat -C PREROUTING -i "$priv_lan" -j PRIVACY_DNS >/dev/null 2>&1 && priv_missing=1
		if grep -q '^ENABLE_PRIVACY=1' /etc/privacy-panel/config 2>/dev/null && \
			grep -q '^BLOCK_IPS=1' /etc/privacy-panel/config 2>/dev/null; then
			iptables -t raw -C PREROUTING -i "$priv_lan" -j PRIVACY_RAW >/dev/null 2>&1 || priv_missing=1
		fi
	fi
	if [ "$priv_missing" = "1" ]; then
		priv_f=$((priv_f + 1))
		if [ "$priv_f" -ge 2 ]; then
			log "隐私拦截面板防火墙跳转缺失，重新应用"
			timeout 90 /usr/lib/privacy-panel/firewall.sh >/dev/null 2>&1 8>&-
			priv_f=0
		fi
	else
		priv_f=0
	fi

	# 智能分流面板（:3037）是管控核心面板：procd 只能拉起进程，服务未被
	# 启动或端口未监听时由守护狗兜底，避免重启后只有 LuCI 壳、没有面板。
	if port_listen 3037; then
		smart_f=0
	else
		smart_f=$((smart_f + 1))
		if [ "$smart_f" -ge 3 ]; then
			log "智能分流面板 :3037 未监听，启动"
			timeout 30 /etc/init.d/smart-proxy start >/dev/null 2>&1 8>&-
			smart_f=0
		fi
	fi

	# LuCI 登录自检：每 2 个周期（约 60 秒）真实提交一次登录表单并销毁会话；
	# 连续失败 2 次后才进入分层修复，避免瞬时抖动重启健康服务。
	if [ -r "$LUCI_SECRET" ]; then
		if [ "$login_nosecret" = "1" ]; then
			log "$LUCI_SECRET 已恢复，继续登录自检"
			login_nosecret=0
		fi
		if [ "$login_secret_bad" = "1" ]; then
			m=$(stat -c %Y "$LUCI_SECRET" 2>/dev/null || echo 0)
			if [ "$m" != "$login_secret_mtime" ]; then
				login_secret_bad=0
				log "$LUCI_SECRET 已更新，恢复登录自检"
			fi
		fi
		if [ "$login_secret_bad" != "1" ]; then
			login_loop=$((login_loop + 1))
			if [ "$login_loop" -ge "$LUCI_TEST_EVERY" ]; then
				login_loop=0
				if luci_login_test; then
					[ "$login_f" -gt 0 ] && log "LuCI 登录自检恢复正常"
					login_f=0
				else
					login_f=$((login_f + 1))
					if [ "$login_f" -eq 1 ]; then
						log "LuCI 登录自检失败（1/2）"
					elif [ "$login_f" -ge 2 ]; then
						luci_repair
						login_f=0
					fi
				fi
			fi
		fi
	else
		if [ "$login_nosecret" = "0" ]; then
			log "缺少 $LUCI_SECRET，跳过 LuCI 登录自检"
			login_nosecret=1
		fi
	fi
done
