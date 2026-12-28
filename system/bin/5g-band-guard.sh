#!/bin/sh
# 5G 频段看护：这款 Compal VOS 5G 固件没有锁频段接口，只能"发现掉到 LTE 就重新选网"。
# 每 10 分钟用模组面板账号查一次当前频段；连续 3 次不是 NR5G n78 就重拨一次 Wan5G。
LOG=/var/log/5g-band.log
STATE=/var/run/5g-band.count
H=https://192.168.225.1
ENC=$(cat /etc/x55-admin.enc 2>/dev/null)
[ -n "$ENC" ] || exit 0
log(){ echo "[$(date '+%F %T')] $*" >> "$LOG"; }

J=/tmp/5gbg.$$
RESP=$(curl -sk -m 8 -c $J -b $J -X POST "$H/cgi-bin/qcmap_auth" -d "type=login&pwd=$ENC&timeout=300&user=YOUR_X55_USER" 2>/dev/null)
rm -f $J
echo "$RESP" | grep -q '"result":"0"' || exit 0
TOK=$(echo "$RESP" | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')
[ -n "$TOK" ] || exit 0
BAND=$(curl -sk -m 8 -H "X-CSRF-Token: $TOK" -X POST "$H/cgi-bin/qcmap_web_cgi" -d "Page=GetBandInfo&mask=0&token=$TOK" 2>/dev/null)
if echo "$BAND" | grep -q 'NR5G' && echo "$BAND" | grep -q 'BAND 78'; then
	echo 0 > "$STATE"
	exit 0
fi
C=0; [ -f "$STATE" ] && C=$(cat "$STATE" 2>/dev/null | tr -dc 0-9); [ -n "$C" ] || C=0
C=$((C+1)); echo "$C" > "$STATE"
log "当前频段异常（第 $C 次）: $BAND"
if [ "$C" -ge 3 ]; then
	log "连续 3 次不在 n78，重拨 Wan5G 触发重新选网"
	ifdown Wan5G >/dev/null 2>&1
	sleep 3
	ifup Wan5G >/dev/null 2>&1
	echo 0 > "$STATE"
fi
