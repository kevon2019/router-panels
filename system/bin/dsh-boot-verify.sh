#!/bin/sh
# DSH boot verification: run once per boot via boot-orchestrator defer.list
# Covers the current external-access setup, iStore/LinkEase state and host services.
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
LOG_DIR=/root/boot-logs
mkdir -p "$LOG_DIR"
TS=$(date +%Y%m%d-%H%M%S)
LOG="$LOG_DIR/dsh-boot-verify-$TS.log"
LATEST="$LOG_DIR/dsh-boot-verify-latest.txt"
FAILS=""
pass=0; fail=0; warn=0; info=0

log() { echo "$*" >> "$LOG"; }
section() { echo "" >> "$LOG"; echo "## $*" >> "$LOG"; }
ok() { pass=$((pass+1)); log "PASS $*"; }
bad() { fail=$((fail+1)); log "FAIL $*"; FAILS="${FAILS}
  - $*"; }
warn() { warn=$((warn+1)); log "WARN $*"; }
info() { info=$((info+1)); log "INFO $*"; }
check() { local d=$1; shift; if "$@" >/dev/null 2>&1; then ok "$d"; else bad "$d"; fi; }
port_listen() { netstat -lnt 2>/dev/null | grep -qE "[:.]$1[[:space:]]"; }
wait_port() { local p=$1; local n=${2:-20}; local i=0; while [ "$i" -lt "$n" ]; do port_listen "$p" && return 0; i=$((i+1)); sleep 1; done; return 1; }
http_code() { curl -s -o /dev/null -m 8 -w '%{http_code}' "$1" 2>/dev/null; }
container_running() { /usr/bin/docker ps --format '{{.Names}}' 2>/dev/null | grep -qx "$1"; }
wait_container() { local c=$1; local n=${2:-30}; local i=0; while [ "$i" -lt "$n" ]; do container_running "$c" && return 0; i=$((i+1)); sleep 2; done; return 1; }
zone_ok() {
	local z=$1 key
	key=$(uci show firewall 2>/dev/null | sed -n "s/^\(firewall\.[^=]*\)\.name='$z'\$/\1/p" | head -1)
	[ -n "$key" ] || return 1
	[ "$(uci -q get "$key.input")" = "REJECT" ] || return 1
	[ "$(uci -q get "$key.forward")" = "REJECT" ] || return 1
}
fw_named_ok() {
	local s
	for s in v6proxy_wan v6proxy_usb5g; do
		[ "$(uci -q get "firewall.$s.dest_port")" = "18443" ] || return 1
		[ "$(uci -q get "firewall.$s.proto")" = "tcp" ] || return 1
	done
	for s in tailscale_wan tailscale_usb5g; do
		[ "$(uci -q get "firewall.$s.dest_port")" = "41641" ] || return 1
		[ "$(uci -q get "firewall.$s.proto")" = "udp" ] || return 1
	done
}

panel_api_ok() {
	local j
	j=$(curl -s -m 8 http://127.0.0.1:18090/api/status) || return 1
	echo "$j" | jq -e '
		(.istore.available == true) and
		((.istore.appCount // 0) >= 1) and
		((.istore.appListEntries // 0) >= (.istore.appCount // 0)) and
		((.istore.static.total // -1) == (.istore.appCount // 0)) and
		((.istore.static.failed // -1) == 0) and
		((.istore.http.failed // -1) == 0) and
		(.istore.http.filemanager == "OK")
	' >/dev/null 2>&1
}
panel_baseline_ok() {
	ls /mnt/data/v6-access/istore-backups/baseline-istore-*.tar.gz >/dev/null 2>&1
}
cf_sync_ok() {
	jq -e '.cfSync.count >= 16 and .cfSync.source == "cloudflare-api" and ([.customApps[]? | select(.cfHostname == "systemguard.example.com")] | length) == 3' \
		/mnt/data/v6-access/panel/state.json >/dev/null 2>&1
}
guard_ok() {
	local s
	s=$(/usr/bin/istore-health-guard.sh status 2>/dev/null) || return 1
	echo "$s" | grep -q '^static_total=[1-9][0-9]*$' || return 1
	echo "$s" | grep -q '^static_failed=0$' || return 1
	echo "$s" | grep -q '^http_failed=0$' || return 1
	echo "$s" | grep -q '^http_filemanager=OK$' || return 1
}
guard_fresh() {
	local f=/root/boot-logs/istore-health-status.txt line then now
	line=$(sed -n 's/^last_static_check=//p' "$f" 2>/dev/null | head -1)
	[ -n "$line" ] || return 1
	then=$(date -d "$line" +%s 2>/dev/null) || return 1
	now=$(date +%s)
	[ $((now - then)) -ge 0 ] && [ $((now - then)) -lt 900 ]
}
no_drawio_excalidraw() {
	/usr/bin/docker ps -a --format '{{.Names}}' 2>/dev/null | grep -qiE 'drawio|excalidraw' && return 1
	/usr/bin/docker images --format '{{.Repository}}:{{.Tag}}' 2>/dev/null | grep -qiE 'drawio|excalidraw' && return 1
	return 0
}
ddns_ok() {
	[ -x /mnt/data/v6-access/ddns-v6.sh ] || return 1
	grep -q '^\* \* \* \* \* /mnt/data/v6-access/ddns-v6.sh' /etc/crontabs/root || return 1
	[ "$(jq -r '.wans[]|select(.name=="Wan10086")|.state' /mnt/data/v6-access/ddns-v6.status.json 2>/dev/null)" = "ok" ] || return 1
	[ "$(jq -r '.wans[]|select(.name=="Wan10010")|.state' /mnt/data/v6-access/ddns-v6.status.json 2>/dev/null)" = "ok" ] || return 1
}
aaaa_ok() {
	local i code
	for i in 1 2 3; do
		code=$(curl -6 -sS -m 10 --cacert /mnt/data/v6-access/certs/fullchain.pem -o /dev/null -w '%{http_code}' https://test.v6.example.com:18443/ 2>/dev/null)
		[ "$code" = "200" ] && return 0
		sleep 2
	done
	return 1
}
dnsmasq_ok() {
	grep -q '^server=/v6.example.com/223.5.5.5$' /etc/dnsmasq.conf 2>/dev/null || return 1
	grep -q '^server=/v6.example.com/1.1.1.1$' /etc/dnsmasq.conf 2>/dev/null || return 1
	grep -q '^server=/example.com/223.5.5.5$' /etc/dnsmasq.conf 2>/dev/null || return 1
	grep -q '^server=/example.com/1.1.1.1$' /etc/dnsmasq.conf 2>/dev/null || return 1
}
v6_src_route_ok() {
	status=$(mwan3 status 2>/dev/null)
	rules=$(ip -6 rule show 2>/dev/null)
	case "$status" in *"interface Wan10010_6 is online"*)
		echo "$rules" | grep -qE '^15[0-9][0-9]:.* lookup 4' || return 1 ;;
	esac
	case "$status" in *"interface Wan10086_6 is online"*)
		echo "$rules" | grep -qE '^15[0-9][0-9]:.* lookup 5' || return 1 ;;
	esac
	return 0
}
cert_ok() {
	openssl x509 -in /mnt/data/v6-access/certs/fullchain.pem -noout -checkend 0 >/dev/null 2>&1 || return 1
	grep -q '^27 4 \* \* \* /mnt/data/v6-access/acme-renew.sh' /etc/crontabs/root || return 1
}
test_v6_ok() {
	[ "$(curl -sS -m 10 --resolve test.v6.example.com:18443:127.0.0.1 --cacert /mnt/data/v6-access/certs/fullchain.pem -o /dev/null -w '%{http_code}' https://test.v6.example.com:18443/ 2>/dev/null)" = "200" ]
}
tailscale_ok() {
	tailscale status --json 2>/dev/null | jq -e '.BackendState == "Running"' >/dev/null 2>&1
}
dsh_web_ok() {
	[ -e /etc/rc.d/S95dsh-web ] || return 1
	port_listen 3210 || return 1
	[ "$(http_code http://192.168.1.254:3210/)" = "302" ] || return 1
}
dsh_jitless_ok() {
	grep -q -- '--jitless' /mnt/apps/dsh/run-web.sh 2>/dev/null || return 1
	grep -q -- 'fetch-https-polyfill.cjs' /mnt/apps/dsh/run-web.sh 2>/dev/null || return 1
	[ -f /mnt/apps/dsh/fetch-https-polyfill.cjs ] || return 1
	local pid
	pid=$(netstat -ltnp 2>/dev/null | awk '/:3210 / { print $NF; exit }' | cut -d/ -f1)
	[ -n "$pid" ] || return 1
	tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -q -- '--jitless' || return 1
	tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -q -- 'fetch-https-polyfill.cjs' || return 1
}
cloudflared_ok() {
	ps w 2>/dev/null | grep -q '[c]loudflared tunnel' || return 1
	grep -q '^cloudflared ' /etc/boot-orchestrator/defer.list || return 1
}

{
	echo "=== DSH boot verification $(date '+%Y-%m-%d %H:%M:%S %Z') ==="
	echo "uptime: $(uptime 2>/dev/null)"
	mavail=$(awk '/^MemAvailable:/{print int($2/1024)}' /proc/meminfo 2>/dev/null)
	sfree=$(awk '/^SwapFree:/{print int($2/1024)}' /proc/meminfo 2>/dev/null)
	echo "MemAvailable=${mavail}MB SwapFree=${sfree}MB load=$(cut -d' ' -f1 /proc/loadavg 2>/dev/null)"

	section "基础与网络"
	check "根文件系统可写" sh -c 'touch /tmp/.bootverify && rm -f /tmp/.bootverify'
	check "/mnt/data 已挂载" sh -c 'grep -q " /mnt/data " /proc/mounts'
	check "LAN IP 192.168.1.254" sh -c "ip -4 addr show 2>/dev/null | grep -q '192.168.1.254'"
	check "默认路由存在" sh -c "ip route 2>/dev/null | grep -q '^default'"
	if ping -c 1 -W 2 223.5.5.5 >/dev/null 2>&1; then ok "WAN 连通性 (223.5.5.5)"; else warn "WAN 连通性检测失败 (223.5.5.5，可能禁 ICMP)"; fi
	check "mwan3 运行" sh -c 'mwan3 status >/dev/null 2>&1'
	check "wan-scheduler 脚本/cron/状态" sh -c '[ -x /usr/bin/wan-scheduler.sh ] && [ -x /etc/init.d/wan-scheduler ] && grep -q "^\* \* \* \* \* /usr/bin/wan-scheduler.sh" /etc/crontabs/root && [ -s /var/run/wan-scheduler.json ]'

	section "WAN 入站收口与防火墙"
	check "firewall zone wan input/forward=REJECT" zone_ok wan
	check "firewall zone usb5g input/forward=REJECT" zone_ok usb5g
	check "18443/tcp 与 41641/udp 放行规则" fw_named_ok
	check "ip6tables zone_wan_input REJECT" sh -c "ip6tables -S zone_wan_input 2>/dev/null | grep -q REJECT"
	check "ip6tables zone_usb5g_input REJECT" sh -c "ip6tables -S zone_usb5g_input 2>/dev/null | grep -q REJECT"
	check "面板 18444 未在 WAN 放行" sh -c "! uci show firewall 2>/dev/null | grep -q '18444'"
	info "已知待办：QWRT 自带远程端口 3200/8897/8443/3478/3480 仍按原配置保留"
	info "已知待办：Wan5G 同时处于 wan 与 usb5g 两个 zone（历史遗留，功能可用）"

	section "三 WAN IPv6 / AAAA / DNS"
	check "ddns-v6 脚本、cron 与 Wan10086/Wan10010 状态" ddns_ok
	check "test.v6.example.com 公网 AAAA 可用 (curl -6 200)" aaaa_ok
	check "dnsmasq example.com/v6 直连解析配置" dnsmasq_ok
	check "IPv6 源前缀分流脚本/hotplug/cron 持久化" sh -c '[ -x /usr/sbin/v6-src-route.sh ] && [ -x /etc/hotplug.d/iface/98-v6-src-route ] && grep -q "/usr/sbin/v6-src-route.sh" /etc/crontabs/root'
	check "IPv6 源前缀分流规则匹配在线 WAN" v6_src_route_ok
	check "dnsmasq 服务运行" sh -c '/etc/init.d/dnsmasq status >/dev/null 2>&1 || pgrep dnsmasq >/dev/null'
	if jq -e '.wans[]|select(.name=="Wan5G")|.state == "no-ipv6"' /mnt/data/v6-access/ddns-v6.status.json >/dev/null 2>&1; then
		info "Wan5G 当前无 IPv6（未插 SIM，预期）"
	fi

	section "TLS / 反向代理 / test.v6"
	check "v6-proxy 容器运行 (host 网络)" sh -c '/usr/bin/docker ps --format "{{.Names}}" | grep -qx v6-proxy'
	check "v6-proxy restart=unless-stopped" sh -c '/usr/bin/docker inspect --format "{{.HostConfig.RestartPolicy.Name}}" v6-proxy | grep -qx unless-stopped'
	check "v6-proxy 18443 监听" port_listen 18443
	check "v6-proxy 18444 监听" port_listen 18444
	check "test.v6.example.com:18443 本机 TLS HTTP 200" test_v6_ok
	check "nginx 证书存在且未过期" cert_ok
	check "ACME 续期 cron 04:27" sh -c "grep -q '^27 4 \* \* \* /mnt/data/v6-access/acme-renew.sh' /etc/crontabs/root"
	check "testsj/tailscale 的 CF ingress 备份存在" sh -c '[ -f /etc/cloudflared/hostnames.txt ] && [ -f /etc/cloudflared/config.yml ]'

	section "统一管理面板"
	check "v6-panel 服务运行" sh -c '/etc/init.d/v6-panel status >/dev/null 2>&1'
	check "v6-panel 开机 defer" sh -c "grep -q '^v6-panel ' /etc/boot-orchestrator/defer.list"
	check "面板 API 18090" sh -c "curl -s -m 8 http://127.0.0.1:18090/api/status >/dev/null"
	check "面板 API iStore 当前清单一致且无失败" panel_api_ok
	check "面板 18444 鉴权入口 (无凭据 401)" sh -c '[ "$(curl -s -o /dev/null -m 8 -w "%{http_code}" http://192.168.1.254:18444/ 2>/dev/null)" = "401" ]'
	check "面板 CF 映射同步且含 systemguard 3 条" cf_sync_ok
	check "面板配置与 iStore 基线备份存在" sh -c 'ls /mnt/data/v6-access/backups/*.tar.gz >/dev/null 2>&1'
	check "iStore 基线备份存在" panel_baseline_ok
	check "面板 Nginx 配置/证书/密码文件" sh -c '[ -f /mnt/data/v6-access/nginx.conf ] && [ -f /mnt/data/v6-access/conf.d/20-panel.conf ] && [ -f /mnt/data/v6-access/conf.d/30-mappings.conf ] && [ -f /mnt/data/v6-access/certs/fullchain.pem ] && [ -f /mnt/data/v6-access/panel-auth.txt ]'

	section "Tailscale 与 Cloudflare Tunnel"
	check "tailscaled 运行" sh -c 'pgrep tailscaled >/dev/null'
	check "Tailscale BackendState=Running" tailscale_ok
	check "Tailscale 开机自启 defer" sh -c "grep -q '^tailscale ' /etc/boot-orchestrator/defer.list"
	check "Tailscale 面板代理联动守护 cron" sh -c "grep -q 'tailscale-panel-guard.sh' /etc/crontabs/root"
	check "Tailscale 面板守护状态" sh -c 'grep -q "tailscale=Running" /var/run/tailscale-panel-guard/status 2>/dev/null'
	check "本地面板证书距到期 >7 天" sh -c 'openssl x509 -in /mnt/data/v6-access/certs/fullchain.pem -noout -checkend 604800 >/dev/null 2>&1'
	check "证书 7 天兜底续签 cron" sh -c "grep -q 'v6-cert-guard.sh' /etc/crontabs/root"
	check "cloudflared 隧道进程" cloudflared_ok
	check "cloudflared 服务在 UCI 启用" sh -c 'uci -q get cloudflared.config.enabled | grep -qx 1'
	check "Cloudflare ingress 本机清单 >=12 条" sh -c '[ "$(wc -l < /etc/cloudflared/hostnames.txt)" -ge 12 ]'
	while IFS='|' read -r hname hport hdesc; do
		[ -n "$hname" ] || continue
		# x55 管理面板依赖 5G 模组在 defer 完成后重新绑定（见 5g-quarantine /
		# wan5g-boot-guard）；开机自检阶段必然还没就绪，不能在这里误报。
		case "$hname" in
			x55.example.com) continue ;;
		esac
		ecode=$(curl -4 -s -o /dev/null -m 8 -w '%{http_code}' "https://$hname/" 2>/dev/null)
		[ "$ecode" = "000" ] && { sleep 1; ecode=$(curl -4 -s -o /dev/null -m 8 -w '%{http_code}' "https://$hname/" 2>/dev/null); }
		ecode6=$(curl -6 -s -o /dev/null -m 8 -w '%{http_code}' "https://$hname/" 2>/dev/null)
		[ "$ecode6" = "000" ] && { sleep 1; ecode6=$(curl -6 -s -o /dev/null -m 8 -w '%{http_code}' "https://$hname/" 2>/dev/null); }
		case "$hname:$ecode:$ecode6" in
			tailscale.example.com:401:401) ok "CF 外网入口 $hname -> 401（面板鉴权入口，IPv4+IPv6）" ;;
			testsj.example.com:200:200) ok "CF 外网入口 $hname -> 200（双栈测试页，IPv4+IPv6）" ;;
			dsh-tp.example.com:302:302) ok "CF 外网入口 $hname -> 302（DSH Web，IPv4+IPv6）" ;;
			istore.example.com:200:200) ok "CF 外网入口 $hname -> 200（iStore，IPv4+IPv6）" ;;
			*:200:200|*:301:301|*:302:302|*:401:401|*:403:403) ok "CF 外网入口 $hname -> IPv4 $ecode / IPv6 $ecode6" ;;
			*) warn "CF 外网入口 $hname 未按预期返回 (IPv4 $ecode / IPv6 $ecode6)" ;;
		esac
	done < /etc/cloudflared/hostnames.txt
	info "x55 公网入口由 wan5g-boot-guard 在 5G 模组重新绑定后复核（5G 隔离设计）"
	check "cloudflared 本次开机 edge discovery 无 DNS 失败" sh -c 'n=$(awk "/Settings:/{n=NR} END{print n}" /var/log/cloudflared.log); [ -n "$n" ] || exit 0; tail -n +$((n+1)) /var/log/cloudflared.log | grep -q "edge discovery: error" && exit 1 || exit 0'
	info "Tailscale 子网路由 192.168.1.0/24 的 Tailscale 管理台批准状态需人工确认（上次仍待批准）"

	section "DSH Web 与自定义入口"
	check "DSH Web 开机 defer" sh -c "grep -q '^dsh-web ' /etc/boot-orchestrator/defer.list"
	check "DSH Web 3210 监听" port_listen 3210
	check "DSH Web LAN HTTP 302" sh -c '[ "$(curl -s -o /dev/null -m 8 -w "%{http_code}" http://192.168.1.254:3210/ 2>/dev/null)" = "302" ]'
	check "DSH 每日重启服务 S99" sh -c '[ -e /etc/rc.d/S99dsh-daily-restart ]'
	check "DSH Web 运行进程" sh -c 'pgrep -f "[d]sh/lib/bin.js|[r]un-web.sh" >/dev/null'
	check "DSH 宿主 --jitless 与 fetch polyfill 生效" dsh_jitless_ok

	section "iStore / LinkEase / 健康守护"
	check "istore-health 守护 status 无失败" guard_ok
	check "istore-health 开机 defer 与 cron" sh -c "grep -q '^istore-health ' /etc/boot-orchestrator/defer.list && grep -q 'istore-health-guard.sh run' /etc/crontabs/root"
	check "app.list 与面板 entry 一致" sh -c 'a=$(grep -c . /etc/istore/app.list); b=$(curl -s -m 8 http://127.0.0.1:18090/api/status | jq -r ".istore.appListEntries // 0" 2>/dev/null); [ "$a" -ge 1 ] && [ "$a" = "$b" ]'
	check "LinkEase 文件管理覆盖层与 SSO 桥" sh -c 'lua -e "assert(loadfile(\"/usr/lib/lua/luci/controller/zz_linkease_file_fix.lua\"))" 2>/dev/null && grep -q "linkease_file_page" /usr/lib/lua/luci/controller/zz_linkease_file_fix.lua && [ -f /usr/lib/lua/luci/model/linkease/auth.lua ]'
	check "iStore 备份脚本 overlay 路径补丁" sh -c "grep -q '/rom/overlay/upper/usr/lib/opkg/info' /usr/libexec/istore/backup"
	check "DrawIO/Excalidraw 无残留容器与镜像" no_drawio_excalidraw
	check "istore-health 本次启动后已完成静态巡检" guard_fresh

	section "容器与主机服务"
	expected="v6-proxy edge-proxy portainer"
	for c in $expected; do wait_container "$c" 20; done
	for c in $expected; do
		if container_running "$c"; then ok "容器运行: $c"; else bad "容器未运行: $c"; fi
	done
	check "Docker daemon 正常" sh -c '/usr/bin/docker info >/dev/null 2>&1'
	check "LXC alpine 容器运行" sh -c 'lxc-info -n alpine -sH 2>/dev/null | grep -qx RUNNING'
	check "Portainer 9000 监听" port_listen 9000
	check "OpenBox 3036 监听" port_listen 3036
	check "x55 9444 监听" port_listen 9444
	check "Desk 8088 监听" port_listen 8088
	check "uhttpd 80 监听" port_listen 80
	check "linkease 19290 监听" port_listen 19290
	check "SSH/dropbear 22 监听" port_listen 22
	check "ttyd 7681 监听" port_listen 7681
	check "ttyd 开机 defer" sh -c "grep -q '^ttyd ' /etc/boot-orchestrator/defer.list"
	while IFS='|' read -r name port desc; do
		[ -n "$name" ] && [ -n "$port" ] || continue
		check "CF 入口本机端口: $name -> $port" port_listen "$port"
	done < /etc/cloudflared/hostnames.txt

	section "开机持久化配置"
	check "dockerd defer" sh -c "grep -q '^dockerd ' /etc/boot-orchestrator/defer.list"
	check "cloudflared defer" sh -c "grep -q '^cloudflared ' /etc/boot-orchestrator/defer.list"
	check "v6-panel defer" sh -c "grep -q '^v6-panel ' /etc/boot-orchestrator/defer.list"
	check "dsh-web defer" sh -c "grep -q '^dsh-web ' /etc/boot-orchestrator/defer.list"
	check "linkease/linkease-app-entry defer" sh -c "grep -q '^linkease ' /etc/boot-orchestrator/defer.list && grep -q '^linkease-app-entry ' /etc/boot-orchestrator/defer.list"
	check "dsh-daily-restart S99" sh -c '[ -e /etc/rc.d/S99dsh-daily-restart ]'
	check "istore-health defer" sh -c "grep -q '^istore-health ' /etc/boot-orchestrator/defer.list"
	check "dsh-boot-verify defer" sh -c "grep -q '^dsh-boot-verify ' /etc/boot-orchestrator/defer.list"
	check "ddns-v6 cron" sh -c "grep -q '^\* \* \* \* \* /mnt/data/v6-access/ddns-v6.sh' /etc/crontabs/root"
	check "istore-health cron" sh -c "grep -q 'istore-health-guard.sh run' /etc/crontabs/root"
	check "所有运行容器 restart 策略" sh -c 'for c in $(/usr/bin/docker ps -q); do r=$(/usr/bin/docker inspect --format "{{.HostConfig.RestartPolicy.Name}}" "$c"); case "$r" in unless-stopped|always) ;; *) exit 1;; esac; done'

	section "已知待办 / 未完成项（不算本次失败）"
	info "OpenFog 已未安装（iStore 清理后不在保留清单）"
	info "Excalidraw 仅 amd64；DrawIO latest 需 48 位 VA（本机 39 位 VA）；Plex/Immich 未部署"
	info "OpenList 未安装；Samba(smbd/wsdd2) 运行中"
	info "Tailscale 子网路由 192.168.1.0/24 仍需在 Tailscale 管理台批准"
	info "Wan5G 无 IPv6（未插 SIM）；QWRT 自带远程端口仍开放"
	info "Docker 长期只保留 portainer/v6-proxy/edge-proxy；cf-* 测试栈与 ittools 已下线"

	section "结果"
	echo "PASS=$pass FAIL=$fail WARN=$warn INFO=$info" >> "$LOG"
	if [ "$fail" -gt 0 ]; then
		echo "FAILURES:${FAILS}" >> "$LOG"
	else
		echo "FAILURES: none" >> "$LOG"
	fi
	cp -f "$LOG" "$LATEST"
	logger -t dsh-boot-verify "PASS=$pass FAIL=$fail WARN=$warn INFO=$info report=$LOG" 2>/dev/null
} >> "$LOG" 2>&1
