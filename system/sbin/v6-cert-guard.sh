#!/bin/sh
# Certificate guard for the v6-access panel.
#
# acme.sh already renews at 30 days before expiry (daily 04:27 cron). This
# guard is the explicit last-week fallback: if the local certificate is within
# 7 days of expiry it invokes acme-renew.sh and verifies the result.
PATH=/usr/sbin:/usr/bin:/sbin:/bin
CERT=/mnt/data/v6-access/certs/fullchain.pem
LOG=/root/boot-logs/v6-cert-guard.log
STATE=/var/run/v6-cert-guard
mkdir -p "$STATE" /root/boot-logs
exec 9>/var/run/v6-cert-guard.lock
flock -n 9 || exit 0

if [ -f "$LOG" ] && [ "$(wc -c < "$LOG" 2>/dev/null || echo 0)" -gt 1048576 ]; then
	tail -c 524288 "$LOG" > "$LOG.tmp" 2>/dev/null && mv "$LOG.tmp" "$LOG"
fi
log() { printf '[%s] %s\n' "$(date '+%F %T')" "$*" >> "$LOG"; }
cert_end() { openssl x509 -in "$1" -noout -enddate 2>/dev/null | sed -n 's/^notAfter=//p'; }

[ -r "$CERT" ] || { log "本地证书不存在或不可读：$CERT"; exit 1; }

# Local cert: act only when 7 days or fewer remain.
if ! openssl x509 -in "$CERT" -noout -checkend $((7 * 86400)) >/dev/null 2>&1; then
	END=$(cert_end "$CERT")
	log "本地面板证书将在 7 天内到期（$END），执行 acme.sh 续签"
	/mnt/data/v6-access/acme-renew.sh >> /mnt/data/v6-access/acme-renew.log 2>&1
	rc=$?
	sleep 2
	NEWEND=$(cert_end "$CERT")
	if openssl x509 -in "$CERT" -noout -checkend $((7 * 86400)) >/dev/null 2>&1; then
		log "续签完成，证书有效期至 $NEWEND（acme rc=$rc）"
	else
		log "续签未成功或仍不足 7 天（acme rc=$rc，notAfter=$NEWEND）"
	fi
fi

# Informational: the public tailscale.example.com edge certificate is managed
# by Cloudflare. Log if it is unexpectedly within 7 days of expiry.
PUB_END=$(timeout 10 sh -c "echo | openssl s_client -servername tailscale.example.com -connect tailscale.example.com:443 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null" 2>/dev/null | sed -n 's/^notAfter=//p')
if [ -n "$PUB_END" ]; then
	PUB_EPOCH=$(date -d "$PUB_END" +%s 2>/dev/null)
	NOW=$(date +%s)
	if [ -n "$PUB_EPOCH" ] && [ "$PUB_EPOCH" -gt 0 ] && [ $((PUB_EPOCH - NOW)) -lt $((7 * 86400)) ]; then
		log "警告：公网 CF 边缘证书 tailscale.example.com 将在 7 天内到期（$PUB_END），由 Cloudflare 自动管理"
	fi
fi
exit 0
