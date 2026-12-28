#!/bin/sh
# =============================================================================
# LuCI 后台任务：全量备份 / MANIFEST 校验
#   router-backup-job.sh backup [with_data] [target]
#   router-backup-job.sh verify <id>
#
# 状态：/var/run/router-backup.status（JSON，LuCI 轮询）
# 日志：/root/boot-logs/router-backup-job.log
# 锁：  /var/run/router-backup.job.lock
# =============================================================================
ROOT=/mnt/data/router-backup
STATUS=/var/run/router-backup.status
JOBLOG=/root/boot-logs/router-backup-job.log
LOCK=/var/run/router-backup.job.lock
mkdir -p /root/boot-logs "$ROOT" 2>/dev/null

log() { printf '[%s] %s\n' "$(date '+%F %T')" "$*" >> "$JOBLOG"; }

write_status() { # $1=json
	local tmp="$STATUS.tmp.$$"
	printf '%s\n' "$1" > "$tmp" && mv "$tmp" "$STATUS"
}

exec 9>"$LOCK"
if ! flock -n 9; then
	write_status '{"state":"failed","action":"backup","rc":1,"error":"another job is running"}'
	log "job busy"
	exit 1
fi

ACTION="$1"
case "$ACTION" in
	backup)
		MODE="$2"
		TARGET="$3"
		[ -n "$MODE" ] || MODE=system
		case "$MODE" in full|system|config) ;; *) MODE=system ;; esac
		[ -n "$TARGET" ] || TARGET="$ROOT"
		STARTED=$(date +%s)
		write_status "$(jq -n --arg action backup --arg target "$TARGET" --arg mode "$MODE" --argjson started "$STARTED" \
			'{state:"running",action:$action,target:$target,mode:$mode,started:$started,log:"/root/boot-logs/router-backup-job.log"}')"
		log "start backup target=$TARGET mode=$MODE"
		: > "$JOBLOG"
		set -- backup
		[ "$MODE" = "full" ] && set -- "$@" --with-data
		[ "$MODE" = "config" ] && set -- "$@" --config-only
		[ -n "$TARGET" ] && set -- "$@" --target "$TARGET"
		/usr/sbin/router-backup.sh "$@" >> "$JOBLOG" 2>&1
		RC=$?
		LATEST=$(cat "$ROOT/LATEST" 2>/dev/null)
		[ -n "$LATEST" ] || LATEST="$TARGET/$(cat "$TARGET/LATEST" 2>/dev/null)"
		if [ "$RC" -eq 0 ] && [ -n "$LATEST" ]; then
			/usr/sbin/router-backup.sh verify "$LATEST" >> "$JOBLOG" 2>&1
			VRC=$?
			[ "$VRC" -eq 0 ] || { RC=$VRC; log "verify failed rc=$VRC"; }
		fi
		SIZE=$(du -sm "$LATEST" 2>/dev/null | awk '{print $1}')
		[ -n "$SIZE" ] || SIZE=0
		if [ "$RC" -eq 0 ]; then
			write_status "$(jq -n --arg action backup --arg latest "$LATEST" --argjson size "$SIZE" \
				--arg mode "$MODE" --argjson started "$STARTED" --argjson ended "$(date +%s)" \
				'{state:"done",action:$action,rc:0,latest:$latest,size_mb:$size,mode:$mode,started:$started,ended:$ended,log:"/root/boot-logs/router-backup-job.log"}')"
			log "backup done rc=0 size=${SIZE}MB mode=$MODE"
		else
			write_status "$(jq -n --arg action backup --argjson rc "$RC" --arg mode "$MODE" --argjson started "$STARTED" \
				--argjson ended "$(date +%s)" \
				'{state:"failed",action:$action,rc:$rc,mode:$mode,started:$started,ended:$ended,log:"/root/boot-logs/router-backup-job.log"}')"
			log "backup failed rc=$RC mode=$MODE"
		fi
		;;
	verify)
		ID="$2"
		case "$ID" in
			router-backup-*) ;;
			*) write_status '{"state":"failed","action":"verify","rc":1,"error":"invalid id"}'; exit 1 ;;
		esac
		DIR="$ROOT/$ID"
		[ -d "$DIR" ] || { write_status '{"state":"failed","action":"verify","rc":1,"error":"backup not found"}'; exit 1; }
		STARTED=$(date +%s)
		write_status "$(jq -n --arg action verify --arg id "$ID" --argjson started "$STARTED" \
			'{state:"running",action:$action,id:$id,started:$started,log:"/root/boot-logs/router-backup-job.log"}')"
		log "start verify $ID"
		: > "$JOBLOG"
		/usr/sbin/router-backup.sh verify "$DIR" >> "$JOBLOG" 2>&1
		RC=$?
		if [ "$RC" -eq 0 ]; then
			write_status "$(jq -n --arg action verify --arg id "$ID" --argjson started "$STARTED" \
				--argjson ended "$(date +%s)" \
				'{state:"done",action:$action,rc:0,id:$id,started:$started,ended:$ended,log:"/root/boot-logs/router-backup-job.log"}')"
			log "verify done $ID"
		else
			write_status "$(jq -n --arg action verify --arg id "$ID" --argjson rc "$RC" --argjson started "$STARTED" \
				--argjson ended "$(date +%s)" \
				'{state:"failed",action:$action,rc:$rc,id:$id,started:$started,ended:$ended,log:"/root/boot-logs/router-backup-job.log"}')"
			log "verify failed $ID rc=$RC"
		fi
		;;
	*)
		write_status '{"state":"failed","action":"unknown","rc":1,"error":"unknown action"}'
		exit 1
		;;
esac
exit 0
