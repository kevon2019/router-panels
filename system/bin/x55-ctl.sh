#!/bin/sh
# x55-ctl.sh — X55 上网卡控制入口（面板与命令行共用）
NODE=/usr/bin/node-x55
CTL=/usr/bin/x55-ctl.sh

port() {
	p=$(cat /var/run/x55.port 2>/dev/null)
	[ -n "$p" ] && [ -e "$p" ] && { echo "$p"; return; }
	for d in /dev/ttyUSB0 /dev/ttyUSB1 /dev/ttyUSB2 /dev/ttyUSB3 /dev/ttyUSB4 /dev/ttyUSB5; do
		[ -e "$d" ] && { echo "$d"; return; }
	done
}

case "$1" in
status)
	# DSHM_ECM_STATUS: 有 AT 口走 AT 查询；没有就按 CDC-ECM 网卡(usb0)汇报
	if P=$(port) && [ -n "$P" ]; then
		exec $NODE /usr/bin/x55-status.js
	fi
	IP=$(ip -4 -o addr show usb0 2>/dev/null | sed -n "s/.*inet \([0-9.]*\).*/\1/p")
	PRESENT=false
	for d in /sys/bus/usb/devices/*; do
		[ -e "$d/idVendor" ] || continue
		if [ "$(cat "$d/idVendor" 2>/dev/null)" = "05c6" ] && [ "$(cat "$d/idProduct" 2>/dev/null)" = "9063" ]; then PRESENT=true; fi
	done
	UP=$(ifstatus Wan5G 2>/dev/null | grep -c "\"up\": true")
	[ -n "$IP" ] || UP=0
	printf "{\"present\":%s,\"at_port\":\"\",\"model\":\"VOS_5G (CDC-ECM)\",\"firmware\":\"\",\"imei\":\"\",\"sim\":\"ecm\",\"cfun\":\"\",\"radio_on\":null,\"rssi\":\"\",\"rssi_dbm\":\"\",\"creg\":\"\",\"reg_state\":\"%s\",\"operator\":\"\",\"act\":\"\",\"ppp0_ip\":\"\",\"usb0_ip\":\"%s\",\"data_iface\":\"%s\",\"error\":\"\"}\n" \
		"$PRESENT" "$([ "$UP" = 1 ] && echo 已连接 || echo 未连接)" "$IP" "$([ -n "$IP" ] && echo usb0 || echo '')"
	;;
at)
	shift
	P=$(port); [ -n "$P" ] || { echo '{"error":"无 AT 端口"}'; exit 1; }
	exec $NODE /usr/bin/x55-at.js "$P" "$@"
	;;
cfun)
	P=$(port); [ -n "$P" ] || exit 1
	exec $NODE /usr/bin/x55-at.js "$P" "AT+CFUN=$2"
	;;
reset)
	P=$(port); [ -n "$P" ] || exit 1
	$NODE /usr/bin/x55-at.js "$P" "AT+CFUN=1,1"
	;;
dial)
	# DSHM_NETIFD_DIAL: 现在由 netifd 的 ppp 协议拨号（面板/按钮/命令行统一走这里）
	/etc/init.d/x55-dial stop 2>/dev/null
	ifup Wan5G >/tmp/x55-ifup.log 2>&1
	sleep 2
	echo '{"ok":true,"action":"dial","log":"'"$(tail -n 2 /tmp/x55-ifup.log 2>/dev/null | tr '\n' ' ')"'"}'
	;;
hangup)
	ifdown Wan5G >/tmp/x55-ifdown.log 2>&1
	sleep 1
	echo '{"ok":true,"action":"hangup"}'
	;;
caps)
	P=$(port); [ -n "$P" ] || exit 1
	exec $NODE /usr/bin/x55-at.js "$P" 'AT+QNWPREFCFG="nr5g_band"' 'AT+QNWPREFCFG="lte_band"' 'AT+QCFG="usbnet"' 'AT+CMGF=1' 'AT+CPMS?'
	;;
sms_list)
	P=$(port); [ -n "$P" ] || exit 1
	exec $NODE /usr/bin/x55-at.js "$P" 'AT+CMGF=1' 'AT+CMGL="ALL"'
	;;
sms_send)
	P=$(port); [ -n "$P" ] || exit 1
	NUM="$2"; TEXT="$3"
	exec $NODE /usr/bin/x55-at.js "$P" 'AT+CMGF=1' "AT+CMGS=\"$NUM\"" "$TEXT" '@CTRLZ'
	;;
log)
	tail -n 80 /var/log/x55.log 2>/dev/null
	;;
save)
	uci set x55.main.apn="$2"
	uci set x55.main.enabled="$3"
	uci set x55.main.weight="$4"
	uci commit x55
	# DSHM_NETIFD_DIAL: APN 同步到 netifd 的 Wan5G，权重同步到 mwan3
	uci set network.Wan5G.apn="$2"
	uci set network.Wan5G.auto="$3"
	uci set mwan3.Wan5G.enabled="$3"
	uci set mwan3.Wan5G_m1.weight="$4"
	uci set mwan3.Wan5G_m1.metric="$4"
	uci commit network
	uci commit mwan3
	. /lib/functions.sh
	# 同步 mwan3 权重
	uci set mwan3.Wan5G_m1.weight="$4" 2>/dev/null
	uci commit mwan3
	/etc/init.d/mwan3 restart >/dev/null 2>&1
	echo '{"ok":true}'
	;;
*)
	echo '{"error":"unknown action"}'
	exit 1
	;;
esac
