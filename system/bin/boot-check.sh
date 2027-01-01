#!/bin/sh
# 开机自检：输出 7 项状态 + 启动时间线
U=$(cut -d. -f1 /proc/uptime)
line(){ echo "----------------------------------------"; }
off(){ # pid -> 开机后多少秒启动
	[ -n "$1" ] || { echo "-"; return; }
	grep -E "^(Name|State)" /dev/null 2>/dev/null
	awk '{print int($22/100)}' /proc/$1/stat 2>/dev/null || echo "-"
}
pidof1(){ pidof "$1" 2>/dev/null | awk '{print $1}'; }

echo "== 开机时间线（秒） uptime=${U}s"
printf "%-18s %-8s %-8s\n" 服务 PID 启动时刻
for s in hostapd pppd mwan3track cloudflared dockerd portainer sing-box openbox-panel uhttpd; do
	p=$(pidof1 $s 2>/dev/null)
	[ -n "$p" ] || p=$(ps w | grep "[${s:0:1}]${s:1}" | awk 'NR==1{print $1}')
	t=$(off "$p")
	printf "%-18s %-8s %s\n" "$s" "${p:--}" "${t}s"
done
p=$(pgrep -f "bin.js web" 2>/dev/null | head -1); printf "%-18s %-8s %s\n" "dsh" "${p:--}" "$(off "$p")s"
line
echo "① WiFi"
echo "  hostapd 进程: $(pidof hostapd | wc -w)"
iw dev 2>/dev/null | grep -E "^\s+ssid" | sed 's/^/  /'
line
echo "② 三线拨号"
for i in usb0 pppoe-Wan10010 pppoe-Wan10086; do
	printf "  %-16s %s\n" "$i" "$(ip -4 addr show $i 2>/dev/null | grep -o 'inet [0-9.]*' || echo 无IP)"
done
line
echo "③ 负载均衡"
mwan3 status 2>/dev/null | grep -E "interface Wan.*(online|offline)" | sed 's/^/  /'
echo "  策略: $(uci show mwan3 2>/dev/null | grep -c 'policy=balanced') 个 balanced 策略"
line
echo "④ Open-Box"
echo "  sing-box: $([ -n "$(pidof1 sing-box)" ] && echo 运行中 || echo 未运行)  面板: $(netstat -tln 2>/dev/null | grep -qc ':3036 ' && echo 3036监听 || echo 未监听)"
echo "  面板页: $(curl -s -o /dev/null -m 5 -w '%{http_code}' http://127.0.0.1:3036/)"
echo "  代理出网: $(curl -s -o /dev/null -m 10 -w '%{http_code}' --socks5-hostname 127.0.0.1:7891 https://www.google.com)"
line
echo "⑤ CF 隧道"
echo "  cloudflared: $([ -n "$(pidof1 cloudflared)" ] && echo 运行中 || echo 未运行)  已注册连接: $(grep -c 'Registered tunnel connection' /var/log/cloudflared.log 2>/dev/null)"
line
echo "⑥ DSH"
echo "  3210: $(netstat -tln 2>/dev/null | grep -c ':3210 ')   URL: $(cat /var/run/dsh-web.url 2>/dev/null | head -c 70)"
line
echo "⑦ Docker"
echo "  dockerd: $([ -n "$(pidof1 dockerd)" ] && echo 运行中 || echo 未运行)"
docker ps --format '  {{.Names}} {{.Status}}' 2>/dev/null | head -3
line
echo "⑧ iStore"
echo "  S49tasks: $([ -e /etc/rc.d/S49tasks ] && echo 已启用 || echo 未启用)  is-opkg: $([ -x /bin/is-opkg ] && echo 有 || echo 无)"
rm -f /tmp/bc.jar; curl -s -c /tmp/bc.jar -o /dev/null -d "luci_username=router&luci_password=CHANGE_ME" http://127.0.0.1/cgi-bin/luci/; echo "  商店页(登录后): $(curl -s -b /tmp/bc.jar -o /dev/null -m 10 -w "%{http_code}" http://127.0.0.1/cgi-bin/luci/admin/store/pages)"
line
echo "直连: $(curl -s -o /dev/null -m 6 -w '%{http_code}' http://www.baidu.com)"
