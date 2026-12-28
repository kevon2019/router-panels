#!/bin/sh
# x55-dial.sh — 5G 模组 PPP 拨号驱动（pppd + chat）
# 无 SIM / 未注册时自动退避重试，不阻塞开机
LOG=/var/log/x55.log
log() { echo "[$(date '+%F %T')] $*" >> "$LOG"; }


P=$(cat /var/run/x55.port 2>/dev/null)
if [ -z "$P" ] || [ ! -e "$P" ]; then
	for d in /dev/ttyUSB0 /dev/ttyUSB1 /dev/ttyUSB2 /dev/ttyUSB3 /dev/ttyUSB4 /dev/ttyUSB5; do
		[ -e "$d" ] && { P="$d"; break; }
	done
fi
[ -n "$P" ] || { log "未找到 AT 端口，退出"; exit 1; }
ln -sf "$P" /dev/x55-at

APN=$(uci -q get x55.main.apn)
[ -n "$APN" ] || APN=3gnet
cat > /etc/ppp/x55-chat <<CHAT
ABORT 'BUSY'
ABORT 'NO CARRIER'
ABORT 'ERROR'
TIMEOUT 60
'' 'AT'
OK 'AT+CFUN=1'
OK 'AT+CGDCONT=1,"IP","$APN"'
OK 'ATD*99#'
CONNECT ''
CHAT

# 无 SIM 时不做无意义的 PPP 协商，退避后重试
SIM=$(/usr/bin/node-x55 /usr/bin/x55-at.js "$P" 'AT+CPIN?' 2>/dev/null | grep -c READY)
if [ "$SIM" != "1" ]; then
	log "未检测到 SIM 卡（或需要 PIN），120 秒后重试"
	sleep 120
	exit 0
fi

log "开始拨号: $P APN=$APN"
exec /usr/sbin/pppd call x55 nodetach
