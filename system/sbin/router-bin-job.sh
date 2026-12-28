#!/bin/sh
# =============================================================================
# router-bin-job.sh — LuCI 后台任务封装（备份 / 校验 / 刷入 / 回滚）
#   router-bin-job.sh backup [--no-payload]
#   router-bin-job.sh verify <id>
#   router-bin-job.sh flash <id>
#   router-bin-job.sh rollback
# 状态: /var/run/router-bin.status (JSON)
# 日志: /root/boot-logs/router-bin-job.log
# =============================================================================
set -u
ROOT=/mnt/data/router-backup/bin
STATUS=/var/run/router-bin.status
STEP=/var/run/router-bin.flash.step
LOG=/root/boot-logs/router-bin-job.log
SUPER=/var/run/router-bin.superlock
mkdir -p /root/boot-logs "$ROOT" 2>/dev/null

log() { printf '[%s] %s\n' "$(date '+%F %T')" "$*" >> "$LOG"; }
write_status() { printf '%s\n' "$1" > "$STATUS.tmp.$$" && mv "$STATUS.tmp.$$" "$STATUS"; }

exec 8>"$SUPER"
if ! flock -n 8; then
	write_status '{"state":"failed","error":"another router-bin job is running"}'
	log "job busy"
	exit 1
fi

ACTION="${1:-}"; shift 2>/dev/null || true
STARTED=$(date +%s)
case "$ACTION" in
	backup)
		write_status "$(jq -n --arg action backup --argjson started "$STARTED" \
			'{state:"running",action:$action,step:"starting",started:$started,log:"/root/boot-logs/router-bin.log"}')"
		log "start backup $*"
		: > "$LOG"
		OUT=$(/usr/sbin/router-bin-backup.sh "$@" 2>&1)
		RC=$?
		printf '%s\n' "$OUT" >> "$LOG"
		if [ "$RC" -eq 0 ]; then
			DEST=$(printf '%s\n' "$OUT" | sed -n 's/^OK //p' | tail -1)
			ID=$(basename "$DEST")
			SIZE=$(du -sm "$DEST" 2>/dev/null | awk '{print $1}')
			BIN=$(ls -1 "$DEST"/*.bin 2>/dev/null | head -1)
			SHA=$(sha256sum "$BIN" 2>/dev/null | awk '{print $1}')
			PAYLOAD=false; [ -f "$DEST/payload.tar.gz" ] && PAYLOAD=true
			VJSON=$(/usr/sbin/router-bin-verify.sh "$ID" 2>/dev/null)
			write_status "$(jq -n --arg action backup --arg id "$ID" --arg dest "$DEST" \
				--arg sha "$SHA" --argjson size "${SIZE:-0}" --argjson payload "$PAYLOAD" \
				--argjson started "$STARTED" --argjson ended "$(date +%s)" --argjson verify "$VJSON" \
				'{state:"done",action:$action,rc:0,id:$id,dest:$dest,size_mb:$size,sha256:$sha,
				  payload:$payload,started:$started,ended:$ended,verify:$verify,log:"/root/boot-logs/router-bin.log"}')"
			log "backup done $ID rc=0"
		else
			write_status "$(jq -n --arg action backup --argjson rc "$RC" --argjson started "$STARTED" \
				--argjson ended "$(date +%s)" \
				'{state:"failed",action:$action,rc:$rc,started:$started,ended:$ended,log:"/root/boot-logs/router-bin.log"}')"
			log "backup failed rc=$RC"
		fi
		;;
	verify)
		ID="${1:-}"
		write_status "$(jq -n --arg action verify --arg id "$ID" --argjson started "$STARTED" \
			'{state:"running",action:$action,step:"verifying",id:$id,started:$started,log:"/root/boot-logs/router-bin.log"}')"
		VJSON=$(/usr/sbin/router-bin-verify.sh "$ID" 2>&1)
		RC=$?
		if [ "$RC" -eq 0 ]; then
			write_status "$(jq -n --arg action verify --arg id "$ID" --argjson started "$STARTED" \
				--argjson ended "$(date +%s)" --argjson result "$VJSON" \
				'{state:"done",action:$action,rc:0,id:$id,result:$result,started:$started,ended:$ended}')"
		else
			write_status "$(jq -n --arg action verify --arg id "$ID" --arg err "$VJSON" \
				--argjson started "$STARTED" --argjson ended "$(date +%s)" \
				'{state:"failed",action:$action,rc:1,id:$id,error:$err,started:$started,ended:$ended}')"
		fi
		;;
	flash)
		ID="${1:-}"
		write_status "$(jq -n --arg action flash --arg id "$ID" --argjson started "$STARTED" \
			'{state:"running",action:$action,step:"starting",id:$id,started:$started,log:"/root/boot-logs/router-bin.log"}')"
		: > "$STEP"
		log "start flash $ID"
		/usr/sbin/router-bin-flash.sh "$ID" --yes >> "$LOG" 2>&1
		RC=$?
		log "flash finished rc=$RC"
		# flash 脚本已写最终 status；这里只补 rc（若仍是 running 则标记失败）
		if jq -e '.state=="running"' "$STATUS" >/dev/null 2>&1; then
			write_status "$(jq -n --arg id "$ID" --argjson rc "$RC" \
				'{state:"failed",action:"flash",id:$id,rc:$rc,error:"flash ended without final status"}')"
		fi
		;;
	rollback)
		write_status "$(jq -n --argjson started "$STARTED" \
			'{state:"running",action:"rollback",step:"starting",started:$started,log:"/root/boot-logs/router-bin.log"}')"
		/usr/sbin/router-bin-flash.sh --rollback >> "$LOG" 2>&1
		RC=$?
		if jq -e '.state=="running"' "$STATUS" >/dev/null 2>&1; then
			write_status "$(jq -n --argjson rc "$RC" \
				'{state:"failed",action:"rollback",rc:$rc,error:"rollback ended without final status"}')"
		fi
		;;
	*)
		write_status '{"state":"failed","error":"unknown action"}'
		exit 1
		;;
esac
exit 0
