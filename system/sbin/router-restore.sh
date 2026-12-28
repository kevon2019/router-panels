#!/bin/sh
# =============================================================================
# 自包含恢复脚本（可放在备份目录 / U 盘根目录 / UBI 救援目录）
#
# 用法：
#   restore-router.sh <备份目录> --yes [--reboot] [--full|--system|--config-only] [--clean]
#   restore-router.sh restore-request --yes [--reboot]
#
# 三种恢复模式：
#   --full          完整恢复：overlay + config + /mnt/data（Docker/OpenBox/全部数据）
#   --system        系统恢复：overlay + config，保留现有 /mnt/data
#   --config-only   仅配置恢复：只恢复 /etc 等配置，不动 overlay 和 /mnt/data
#   （默认 --full；旧备份没有 data.tar.gz 时请显式选 --system）
#
# 恢复-request：读取 /mnt/data/router-backup/RESTORE.request，用于开机
# router-restore 服务；正常情况不需要手动用。
#
# 安全：
#   - 默认覆盖 overlay upper，不删除额外文件；--clean 才会清空 upper（慎用）。
#   - 先校验 MANIFEST + 自动前置验证；失败中止。
#   - 完整恢复会先做当前 /mnt/data 回滚快照，再解包数据。
#   - 恢复完成后建议重启；--reboot 调用 /sbin/reboot（DSH 会话需要最终步授权）。
# =============================================================================
SELF_DIR=$(cd "$(dirname "$0")" 2>/dev/null && pwd)
ROOT=/mnt/data/router-backup
RESCUE=/mnt/ubi0_2/router-rescue
LOG=/root/boot-logs/router-restore.log
mkdir -p /root/boot-logs 2>/dev/null

log() {
	printf '[%s] %s\n' "$(date '+%F %T')" "$*" >> "$LOG" 2>/dev/null
	logger -t router-restore "$*" 2>/dev/null
}
die() { echo "错误：$*" >&2; log "ERROR: $*"; exit 1; }

MODE=restore
RESTORE_MODE=full
BACKUP_DIR=""
YES=0
REBOOT=0
CONFIG_ONLY=0
CLEAN=0

if [ "$1" = "restore-request" ]; then
	MODE=request
	shift
	REQ="$ROOT/RESTORE.request"
	[ -s "$REQ" ] || { echo "没有 RESTORE.request"; exit 0; }
	BACKUP_DIR=$(sed -n '1p' "$REQ" 2>/dev/null)
	REQ_MODE=$(sed -n 's/^mode=//p' "$REQ" 2>/dev/null | tail -1)
	REQ_CLEAN=$(sed -n 's/^clean=//p' "$REQ" 2>/dev/null | tail -1)
	case "$REQ_MODE" in full|system|config) RESTORE_MODE="$REQ_MODE" ;; esac
	[ "$REQ_CLEAN" = "1" ] && CLEAN=1
	case "$BACKUP_DIR" in
		"$ROOT"/*|"$RESCUE"/*) ;;
		*) die "RESTORE.request 路径不在允许范围: $BACKUP_DIR" ;;
	esac
	[ -d "$BACKUP_DIR" ] || { BACKUP_DIR="$ROOT/$(basename "$BACKUP_DIR")"; }
else
	BACKUP_DIR="$1"
	[ -n "$BACKUP_DIR" ] && shift
fi

while [ $# -gt 0 ]; do
	case "$1" in
		--yes) YES=1; shift ;;
		--reboot) REBOOT=1; shift ;;
		--full) RESTORE_MODE=full; shift ;;
		--system) RESTORE_MODE=system; shift ;;
		--config-only) RESTORE_MODE=config; shift ;;
		--clean) CLEAN=1; shift ;;
		*) die "未知参数 $1" ;;
	esac
done
[ "$RESTORE_MODE" = "config" ] && CONFIG_ONLY=1

# 从救援目录运行时，优先找 sda2 上的全量备份
if [ -z "$BACKUP_DIR" ] || [ ! -d "$BACKUP_DIR" ]; then
	BACKUP_DIR="$SELF_DIR"
fi
if [ ! -f "$BACKUP_DIR/overlay-upper.tar.gz" ] && [ -s "$ROOT/LATEST" ]; then
	CAND=$(cat "$ROOT/LATEST" 2>/dev/null)
	[ -d "$CAND" ] || CAND="$ROOT/$(basename "$CAND")"
	[ -f "$CAND/overlay-upper.tar.gz" ] && BACKUP_DIR="$CAND"
fi
[ -d "$BACKUP_DIR" ] || die "备份目录不存在"
[ -f "$BACKUP_DIR/overlay-upper.tar.gz" ] || [ -f "$BACKUP_DIR/config.tar.gz" ] || die "备份目录既无 overlay 也无 config"
[ "$CONFIG_ONLY" = "1" ] || [ -f "$BACKUP_DIR/overlay-upper.tar.gz" ] || CONFIG_ONLY=1

echo "备份目录: $BACKUP_DIR"
echo "配置: overlay=$([ -f "$BACKUP_DIR/overlay-upper.tar.gz" ] && echo yes || echo no) config=$([ -f "$BACKUP_DIR/config.tar.gz" ] && echo yes || echo no) data=$([ -f "$BACKUP_DIR/data.tar.gz" ] && echo yes || echo no)"
echo "模式: $RESTORE_MODE   clean=$CLEAN   reboot=$REBOOT"

if [ "$YES" != "1" ]; then
	echo
	echo "这会覆盖路由器 overlay/config。确认请输入 YES："
	read -r ans
	[ "$ans" = "YES" ] || { echo "已取消"; exit 1; }
fi

# ---- 自动前置验证（任何恢复都先跑） ----
if [ -x /usr/sbin/router-restore-preflight.sh ]; then
	echo
	echo "== 自动恢复前置验证（$RESTORE_MODE） =="
	if [ "$RESTORE_MODE" = "config" ]; then
		PF_ARG=--config-only
	elif [ "$RESTORE_MODE" = "system" ]; then
		PF_ARG=--system
	else
		PF_ARG=--full
	fi
	/usr/sbin/router-restore-preflight.sh "$BACKUP_DIR" "$PF_ARG" || {
		log "PREFLIGHT FAILED ($RESTORE_MODE) $BACKUP_DIR"
		[ "$MODE" = "request" ] && rm -f "$ROOT/RESTORE.request"
		exit 1
	}
else
	log "WARN 缺少 router-restore-preflight.sh，跳过前置验证"
fi

# ---- 校验 ----
if [ -f "$BACKUP_DIR/MANIFEST.sha256" ]; then
	echo "校验 MANIFEST..."
	(cd "$BACKUP_DIR" && sha256sum -c MANIFEST.sha256) || die "MANIFEST 校验失败"
else
	log "WARN 无 MANIFEST，跳过校验"
fi

# ---- 备份当前 overlay 到回滚目录 ----
if [ "$CONFIG_ONLY" = "0" ] && [ -d /rom/overlay/upper ]; then
	ROLLBACK="$(dirname "$BACKUP_DIR")/router-rollback-$(date +%Y%m%d-%H%M%S)"
	mkdir -p "$ROLLBACK" 2>/dev/null
	if [ -d "$ROLLBACK" ]; then
		log "当前 overlay 回滚快照 -> $ROLLBACK"
		EXR="$ROLLBACK/.tar-exclude"
		cat > "$EXR" <<'EOF'
./mnt/*
./proc/*
./sys/*
./dev/*
./tmp/*
./var/run/*
./var/lock/*
EOF
		nice -n 19 tar -C /rom/overlay/upper -czf "$ROLLBACK/overlay-before-restore.tar.gz" -X "$EXR" . 2>>"$LOG" || \
			log "WARN 回滚快照失败（继续）"
		rm -f "$EXR"
	fi
fi

if [ "$CONFIG_ONLY" = "1" ]; then
	# ---- 纯配置恢复 ----
	[ -f "$BACKUP_DIR/config.tar.gz" ] || die "没有 config.tar.gz"
	log "恢复 config.tar.gz -> /"
	tar -xzf "$BACKUP_DIR/config.tar.gz" -C / || die "config 解包失败"
else
	# ---- 全量 overlay 恢复 ----
	[ -f "$BACKUP_DIR/overlay-upper.tar.gz" ] || die "没有 overlay-upper.tar.gz"
	STAGE="$(dirname "$BACKUP_DIR")/.router-restore-stage.$$"
	mkdir -p "$STAGE" || die "无法创建 staging $STAGE"
	log "解包 overlay 到 staging ..."
	tar -xzf "$BACKUP_DIR/overlay-upper.tar.gz" -C "$STAGE" || { rm -rf "$STAGE"; die "overlay 解包失败"; }

	UPPER=/rom/overlay/upper
	if [ ! -d "$UPPER" ]; then
		# failsafe / overlay 未挂载：手动挂 sda1
		mkdir -p /mnt/router-overlay
		mount /dev/sda1 /mnt/router-overlay 2>/dev/null || { rm -rf "$STAGE"; die "无法挂载 /dev/sda1"; }
		UPPER=/mnt/router-overlay/upper
	fi
	[ -d "$UPPER" ] || { rm -rf "$STAGE"; die "overlay upper 不存在: $UPPER"; }

	if pidof dockerd >/dev/null 2>&1; then
		log "停止 dockerd，避免恢复时写 overlay"
		/etc/init.d/dockerd stop >/dev/null 2>&1
	fi

	if [ "$CLEAN" = "1" ]; then
		log "WARN --clean：清空 $UPPER"
		rm -rf "$UPPER"/* 2>/dev/null
	fi
	log "写入 overlay upper ..."
	(cd "$STAGE" && tar -cf - .) | tar -C "$UPPER" -xf - || { rm -rf "$STAGE"; die "写入 overlay upper 失败"; }
	rm -rf "$STAGE"
	sync
fi

# ---- 数据分区：仅完整恢复覆盖 /mnt/data ----
if [ "$RESTORE_MODE" = "full" ]; then
	[ -f "$BACKUP_DIR/data.tar.gz" ] || die "完整恢复需要 data.tar.gz；请使用系统恢复或仅配置恢复"
	DROLL="$(dirname "$BACKUP_DIR")/router-data-rollback-$(date +%Y%m%d-%H%M%S)"
	mkdir -p "$DROLL" 2>/dev/null
	if [ -d "$DROLL" ]; then
		EXD="$DROLL/.tar-exclude-data"
		: > "$EXD"
		printf './router-backup/*\n' >> "$EXD"
		case "$BACKUP_DIR" in
			/mnt/data/*) printf './%s/*\n' "${BACKUP_DIR#/mnt/data/}" >> "$EXD" ;;
		esac
		log "当前 /mnt/data 数据回滚快照 -> $DROLL"
		nice -n 19 tar -C /mnt/data -czf "$DROLL/data-before-restore.tar.gz" -X "$EXD" . 2>>"$LOG" || \
			log "WARN 数据回滚快照失败（继续）"
		rm -f "$EXD"
	fi
	log "恢复 /mnt/data（Docker/OpenBox/完整数据）..."
	tar -xzf "$BACKUP_DIR/data.tar.gz" -C /mnt/data || die "data 解包失败"
elif [ "$RESTORE_MODE" = "system" ]; then
	log "系统恢复：保留现有 /mnt/data（Docker/OpenBox 数据不覆盖）"
fi

# ---- 重启前自检：不通过则回滚并不重启 ----
if [ -x /usr/sbin/router-restore-postcheck.sh ]; then
	if ! /usr/sbin/router-restore-postcheck.sh "$RESTORE_MODE"; then
		log "POSTCHECK FAILED ($RESTORE_MODE)，回滚且不重启"
		if [ -n "$ROLLBACK" ] && [ -f "$ROLLBACK/overlay-before-restore.tar.gz" ] && [ -d "$UPPER" ]; then
			rm -rf "$UPPER"/* 2>/dev/null
			tar -xzf "$ROLLBACK/overlay-before-restore.tar.gz" -C "$UPPER" 2>>"$LOG" || \
				log "WARN overlay rollback failed"
		fi
		if [ -n "$DROLL" ] && [ -f "$DROLL/data-before-restore.tar.gz" ]; then
			tar -xzf "$DROLL/data-before-restore.tar.gz" -C /mnt/data 2>>"$LOG" || \
				log "WARN data rollback failed"
		fi
		sync
		[ "$MODE" = "request" ] && rm -f "$ROOT/RESTORE.request"
		exit 1
	fi
fi

printf '%s\nmode=%s\nclean=%s\n' "$BACKUP_DIR" "$RESTORE_MODE" "$CLEAN" > /var/run/router-restore.pending
if [ "$MODE" = "request" ]; then
	rm -f "$ROOT/RESTORE.request"
fi
log "恢复完成：$BACKUP_DIR"
echo "恢复完成。建议重启路由器。"

if [ "$REBOOT" = "1" ]; then
	log "执行重启"
	sync
	/sbin/reboot
else
	echo "未自动重启；请执行 /sbin/reboot（DSH 会话先 dsh-preflight.sh reboot --final）。"
fi
