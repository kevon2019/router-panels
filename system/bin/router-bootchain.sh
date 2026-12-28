#!/bin/sh
# 启动编排：WiFi → 双 WAN 拨号 → mwan3 负载均衡 → CF 隧道 → Open-Box
TAG=bootchain
log() { logger -t "$TAG" "$*"; }
wait_wan() {  # $1=接口名  $2=最多等待秒数
	i=0
	while [ $i -lt $2 ]; do
		if ip -4 -o addr show "pppoe-$1" 2>/dev/null | grep -q "inet "; then
			return 0
		fi
		i=$((i + 2)); sleep 2
	done
	return 1
}

# ---------- 1. 等 WiFi 就绪 ----------
i=0
while [ $i -lt 90 ]; do
	if [ -S /var/run/hostapd/global ] && pgrep -f "hostapd" >/dev/null 2>&1; then
		break
	fi
	i=$((i + 1)); sleep 1
done
sleep 3
log "步骤1 完成：WiFi 就绪（等待 ${i}s）"

# ---------- 2. 双 WAN 拨号 ----------
ip link set eth4 up 2>/dev/null
ip link set eth5 up 2>/dev/null
ifup Wan10010 2>/dev/null
ifup Wan10086 2>/dev/null
wait_wan Wan10010 60 || { log "Wan10010 首轮未成功，重试"; ifup Wan10010 2>/dev/null; wait_wan Wan10010 60; }
wait_wan Wan10086 60 || { log "Wan10086 首轮未成功，重试"; ifup Wan10086 2>/dev/null; wait_wan Wan10086 60; }
log "步骤2 完成：Wan10010=$(ip -4 -o addr show pppoe-Wan10010 2>/dev/null | awk "{print \$4}" | cut -d/ -f1) Wan10086=$(ip -4 -o addr show pppoe-Wan10086 2>/dev/null | awk "{print \$4}" | cut -d/ -f1)"

# ---------- 3. 负载均衡 ----------
/etc/init.d/mwan3 start >/dev/null 2>&1
i=0
while [ $i -lt 30 ]; do
	mwan3 status 2>/dev/null | grep -q "Wan10010 is online" && \
	mwan3 status 2>/dev/null | grep -q "Wan10086 is online" && break
	i=$((i + 2)); sleep 2
done
log "步骤3 完成：mwan3 负载均衡上线"

# ---------- 4. CF 隧道 ----------
/etc/init.d/cloudflared start >/dev/null 2>&1
i=0
while [ $i -lt 40 ]; do
	logread 2>/dev/null | grep -q "Registered tunnel connection" && break
	i=$((i + 2)); sleep 2
done
log "步骤4 完成：CF 隧道已注册"

# ---------- 5. Open-Box ----------
/etc/init.d/openbox start >/dev/null 2>&1
/etc/init.d/openbox-panel start >/dev/null 2>&1
sleep 5
log "步骤5 完成：Open-Box 已启动"

# ---------- 6. 常驻守护（保持双 WAN 在线） ----------
f10=0; f86=0
while true; do
	sleep 20
	ip link set eth4 up 2>/dev/null
	ip link set eth5 up 2>/dev/null
	if ip -4 -o addr show pppoe-Wan10010 2>/dev/null | grep -q "inet "; then
		f10=0
	else
		f10=$((f10 + 1))
		[ $f10 -le 3 ] && { log "Wan10010 掉线，重拨（第 ${f10} 次）"; ifup Wan10010 2>/dev/null; }
	fi
	if ip -4 -o addr show pppoe-Wan10086 2>/dev/null | grep -q "inet "; then
		f86=0
	else
		f86=$((f86 + 1))
		[ $f86 -le 3 ] && { log "Wan10086 掉线，重拨（第 ${f86} 次）"; ifup Wan10086 2>/dev/null; }
	fi
	# CF 隧道挂了就拉起来
	if ! pgrep -f "cloudflared tunnel" >/dev/null 2>&1; then
		log "CF 隧道进程不存在，重启"
		/etc/init.d/cloudflared restart >/dev/null 2>&1
	fi
done
