#!/bin/sh
# 等三条 WAN 都拿到 IP（最多 120 秒），再检查 mwan3 状态
i=0
while [ $i -lt 30 ]; do
	n=0
	for w in usb0 pppoe-Wan10010 pppoe-Wan10086; do
		ip -4 addr show "$w" 2>/dev/null | grep -q "inet " && n=$((n+1))
	done
	[ $n -ge 3 ] && break
	i=$((i+1)); sleep 4
done
sleep 5
if mwan3 status 2>/dev/null | grep -qE "is error|tracking is paused"; then
	logger -t mwan3-bootfix "开机后 mwan3 未就绪，自动重启"
	/etc/init.d/mwan3 restart >/dev/null 2>&1
else
	logger -t mwan3-bootfix "mwan3 状态正常"
fi
