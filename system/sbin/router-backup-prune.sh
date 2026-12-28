#!/bin/sh
# =============================================================================
# 每月全量备份 + 保留策略
#   1. 先做一次完整全量备份（overlay+config+data，含 Docker/OpenBox/DSH/iStore）
#   2. MANIFEST 校验 + 恢复前置验证通过后，才允许清理
#   3. 只保留最新 1 个完整全量包；非完整/多余包删除
#
# 任何一步失败都不删除旧备份。
# =============================================================================
ROOT=/mnt/data/router-backup
LOG=/root/boot-logs/router-backup-prune.log
KEEP=1
mkdir -p /root/boot-logs "$ROOT" 2>/dev/null

log() { printf '[%s] %s\n' "$(date '+%F %T')" "$*" | tee -a "$LOG"; }
die() { log "ERROR: $*"; exit 1; }

echo "== 月度全量备份 =="
log "开始月度完整备份（含 /mnt/data）"
/usr/sbin/router-backup.sh backup --with-data --target "$ROOT" >> "$LOG" 2>&1 || die "月度全量备份失败，保留所有旧备份"

[ -s "$ROOT/LATEST" ] || die "没有 LATEST，保留所有旧备份"
NEW=$(cat "$ROOT/LATEST")
[ -d "$NEW" ] || die "LATEST 目录不存在: $NEW，保留所有旧备份"
[ -f "$NEW/MANIFEST.sha256" ] || die "新备份无 MANIFEST，保留所有旧备份"
[ -f "$NEW/data.tar.gz" ] || die "新备份无 data.tar.gz（不是完整全量），保留所有旧备份"
[ -f "$NEW/overlay-upper.tar.gz" ] || die "新备份无 overlay，保留所有旧备份"
log "新备份: $NEW"

/usr/sbin/router-backup.sh verify "$NEW" >> "$LOG" 2>&1 || die "新备份 MANIFEST 校验失败，保留所有旧备份"
log "MANIFEST 校验通过"

/usr/sbin/router-restore-preflight.sh "$NEW" --full >> "$LOG" 2>&1 || die "新备份恢复前置验证失败，保留所有旧备份"
log "恢复前置验证通过"

echo "== 保留最新 $KEEP 个完整全量包 =="
FULL=$(find "$ROOT" -maxdepth 1 -type d -name 'router-backup-*' -exec sh -c '
	for d; do
		[ -f "$d/data.tar.gz" ] && [ -f "$d/MANIFEST.sha256" ] && [ -f "$d/overlay-upper.tar.gz" ] && printf "%s\n" "$d"
	done
' sh {} + 2>/dev/null | xargs -r ls -1dt 2>/dev/null)
[ -n "$FULL" ] || die "没有完整全量包，保留所有旧备份"

n=0
for d in $FULL; do
	n=$((n + 1))
	[ "$n" -le "$KEEP" ] && continue
	log "删除多余全量包: $d"
	rm -rf "$d"
done

# 非完整/未完成/系统模式旧包：保留不超过 KEEP 个完整包后删除
for d in "$ROOT"/router-backup-*; do
	[ -d "$d" ] || continue
	case " $FULL " in
		*" $d "*) continue ;;
	esac
	log "删除非完整/多余备份: $d"
	rm -rf "$d"
done

log "月度备份与清理完成；保留 $(find "$ROOT" -maxdepth 1 -type d -name 'router-backup-*' | wc -l) 个备份"
