#!/bin/sh
# =============================================================================
# 路由器全量备份 / 一键恢复管理
#
# 备份落点：
#   /mnt/data/router-backup/        sda2 DATA 分区（firstboot 只清 sda1 overlay，不清 sda2）
#   /mnt/ubi0_2/router-rescue/      内部 UBI 小救援副本（配置 + 恢复脚本，136MB 可用）
#
# 用法：
#   router-backup.sh backup [--target DIR] [--with-data]
#   router-backup.sh list
#   router-backup.sh verify [备份目录]
#   router-backup.sh restore-latest --yes [--reboot]
#   router-backup.sh arm-restore          # 写 RESTORE.request，下次开机由 router-restore 服务执行
#   router-backup.sh status
#
# 说明：
#   - 默认备份“系统全量”：overlay upper + /etc + /usr/local + /www + /root/dsh-ws1
#     + metadata + 固件 mtd 原始镜像；不把 /mnt/data 复制到它自己。
#   - --with-data 仅在目标不是 /mnt/data 同一分区时，额外备份 /mnt/data。
#   - 备份目录 700；包含密钥/配置，注意保管。
# =============================================================================
ROOT=/mnt/data/router-backup
RESCUE=/mnt/ubi0_2/router-rescue
LOG=/root/boot-logs/router-backup.log
mkdir -p /root/boot-logs 2>/dev/null

log() {
	printf '[%s] %s\n' "$(date '+%F %T')" "$*" >> "$LOG" 2>/dev/null
	logger -t router-backup "$*" 2>/dev/null
}
die() { echo "错误：$*" >&2; log "ERROR: $*"; exit 1; }
usage() {
	cat <<'EOF'
用法:
  router-backup.sh backup [--target DIR] [--with-data]
  router-backup.sh list
  router-backup.sh verify [备份目录]
  router-backup.sh restore-latest --yes [--reboot]
  router-backup.sh arm-restore
  router-backup.sh status
EOF
}

latest_dir() {
	[ -s "$ROOT/LATEST" ] || return 1
	local d
	d=$(cat "$ROOT/LATEST" 2>/dev/null)
	[ -d "$d" ] || d="$ROOT/$(basename "$d")"
	[ -d "$d" ] || return 1
	printf '%s\n' "$d"
}

do_backup() {
	local target="$ROOT" with_data=0 config_only=0 dir free rc
	while [ $# -gt 0 ]; do
		case "$1" in
			--target) target="$2"; shift 2 ;;
			--with-data) with_data=1; shift ;;
			--system) with_data=0; shift ;;
			--config-only) config_only=1; shift ;;
			*) die "未知参数 $1" ;;
		esac
	done
	[ -d /rom/overlay/upper ] || die "/rom/overlay/upper 不存在"
	mkdir -p "$target" || die "无法创建 $target"
	chmod 700 "$target" 2>/dev/null
	free=$(df -Pm "$target" 2>/dev/null | awk 'NR==2{print $4}')
	[ -n "$free" ] || free=0
	[ "$free" -ge 2600 ] || die "$target 可用空间 ${free}MB，至少需要 2600MB"

	dir="$target/router-backup-$(date +%Y%m%d-%H%M%S)"
	mkdir -p "$dir/metadata" "$dir/firmware" || die "无法创建备份目录"
	chmod 700 "$dir" 2>/dev/null
	log "开始全量备份 -> $dir"

	# ---- metadata ----
	uci export > "$dir/metadata/uci.txt" 2>/dev/null
	opkg list-installed > "$dir/metadata/opkg-installed.txt" 2>/dev/null
	cp /usr/lib/opkg/status "$dir/metadata/opkg-status" 2>/dev/null
	fw_printenv > "$dir/metadata/uboot-env.txt" 2>/dev/null
	ubinfo -a > "$dir/metadata/ubinfo.txt" 2>/dev/null
	cat /proc/mtd > "$dir/metadata/proc-mtd.txt" 2>/dev/null
	uname -a > "$dir/metadata/uname.txt" 2>/dev/null
	df -hT > "$dir/metadata/df.txt" 2>/dev/null
	lsblk -f > "$dir/metadata/lsblk.txt" 2>/dev/null
	cp /etc/openwrt_release "$dir/metadata/openwrt_release" 2>/dev/null
	cp /etc/config/fstab "$dir/metadata/fstab" 2>/dev/null
	cp /etc/config/network "$dir/metadata/network" 2>/dev/null
	cp /etc/rc.local "$dir/metadata/rc.local" 2>/dev/null
	cat /proc/cmdline > "$dir/metadata/cmdline.txt" 2>/dev/null

	# ---- config（救援/纯配置恢复） ----
	set --
	for p in etc usr/local www root/dsh-ws1 \
		usr/sbin/router-backup.sh usr/sbin/router-backup-job.sh usr/sbin/router-backup-prune.sh \
		usr/sbin/router-restore.sh usr/sbin/router-restore-preflight.sh usr/sbin/router-restore-verify.sh usr/sbin/router-restore-postcheck.sh \
		usr/libexec/rpcd/luci.router_backup \
		usr/share/luci/menu.d/luci-app-router-backup.json \
		usr/share/rpcd/acl.d/luci-app-router-backup.json; do
		[ -e "/$p" ] && set -- "$@" "$p"
	done
	if [ $# -gt 0 ]; then
		nice -n 19 tar -C / -czf "$dir/config.tar.gz" "$@" 2>>"$LOG"
		rc=$?
		[ "$rc" -eq 0 ] || log "WARN config.tar.gz rc=$rc"
	else
		log "WARN 没有可打包的配置目录"
	fi

	if [ "$config_only" = "1" ]; then
		log "仅配置备份：跳过 overlay/firmware/data"
	else
	# ---- overlay upper（系统全量核心） ----
	log "打包 overlay upper（约 3.5G）..."
	EX="$dir/.tar-exclude"
	cat > "$EX" <<'EOF'
./mnt/data
./mnt/data/*
./mnt/ubi0_2
./mnt/ubi0_2/*
./mnt/router-overlay
./mnt/router-overlay/*
./mnt/sda1
./mnt/sda1/*
./mnt/sda2
./mnt/sda2/*
./mnt/usb
./mnt/usb/*
./proc/*
./sys/*
./dev/*
./tmp/*
./var/run/*
./var/lock/*
EOF
	nice -n 19 tar -C /rom/overlay/upper -czf "$dir/overlay-upper.tar.gz" -X "$EX" . 2>>"$LOG"
	rc=$?
	rm -f "$EX"
	[ "$rc" -eq 0 ] || log "WARN overlay-upper.tar.gz rc=$rc"

	# ---- 固件 mtd 原始镜像（灾难恢复用，不自动刷写） ----
	log "备份 mtd 分区..."
	for m in /dev/mtdblock*; do
		[ -r "$m" ] || continue
		nice -n 19 dd if="$m" of="$dir/firmware/$(basename "$m").bin" bs=1M 2>/dev/null
	done

	# ---- 数据分区（完整备份：含 Docker/OpenBox/所有 /mnt/data 数据） ----
	if [ "$with_data" = "1" ]; then
		local data_mb free_now need_mb
		data_mb=$(du -sm /mnt/data 2>/dev/null | awk '{print $1}')
		[ -n "$data_mb" ] || data_mb=0
		free_now=$(df -Pm "$target" 2>/dev/null | awk 'NR==2{print $4}')
		[ -n "$free_now" ] || free_now=0
		# 压缩后的数据快照按最保守的 1/3 估算，再加 2GB 余量。
		# 旧逻辑要求与 /mnt/data 等量的空闲空间（还把本轮已写入的 partial 算进 data_mb），
		# 在数据量增长后即使实际空间充足也会误报不足。
		need_mb=$((data_mb / 3 + 2000))
		if [ "$free_now" -lt "$need_mb" ]; then
			die "$target 当前可用 ${free_now}MB，/mnt/data ${data_mb}MB，压缩备份至少预留 ${need_mb}MB"
		fi
		log "额外备份 /mnt/data（约 ${data_mb}MB，当前可用 ${free_now}MB，预留 ${need_mb}MB，含 Docker/OpenBox 数据）..."
		EX2="$dir/.tar-exclude-data"
		: > "$EX2"
		printf './router-backup/*\n' >> "$EX2"
		case "$target" in
			/mnt/data/*) printf './%s/*\n' "${target#/mnt/data/}" >> "$EX2" ;;
		esac
		nice -n 19 tar -C /mnt/data -czf "$dir/data.tar.gz" -X "$EX2" . 2>>"$LOG"
		rc=$?
		rm -f "$EX2"
		[ "$rc" -eq 0 ] || log "WARN data.tar.gz rc=$rc"
		[ -s "$dir/data.tar.gz" ] || log "WARN data.tar.gz 为空"
	fi

	fi

	# ---- 恢复脚本 + 说明 ----
	cp /usr/sbin/router-restore.sh "$dir/restore-router.sh" 2>/dev/null
	cp /usr/sbin/router-backup.sh "$dir/backup-router.sh" 2>/dev/null
	chmod 700 "$dir/restore-router.sh" "$dir/backup-router.sh" 2>/dev/null
	cat > "$dir/README.txt" <<'EOF'
恢复（在路由器 SSH 或 failsafe 下）：
  ./restore-router.sh --yes --reboot
或指定纯配置恢复：
  ./restore-router.sh --config-only --yes --reboot

注意：restore 会覆盖 overlay upper，然后重启；请确认备份目录正确。
EOF

	# ---- manifest ----
	(
		cd "$dir" || exit 1
		sha256sum overlay-upper.tar.gz config.tar.gz restore-router.sh backup-router.sh 2>/dev/null
		[ -f data.tar.gz ] && sha256sum data.tar.gz 2>/dev/null
		sha256sum metadata/* firmware/* 2>/dev/null
	) > "$dir/MANIFEST.sha256" 2>/dev/null

	printf '%s\n' "$dir" > "$target/LATEST"

	# ---- 一键恢复入口（sda2 根目录） ----
	cat > /mnt/data/RESTORE-ROUTER.sh <<'EOF'
#!/bin/sh
# 重置后：挂载 sda2 到 /mnt，然后执行 /mnt/RESTORE-ROUTER.sh --yes --reboot
BASE=$(cd "$(dirname "$0")" 2>/dev/null && pwd)/router-backup
[ -f "$BASE/LATEST" ] || { echo "找不到 $BASE/LATEST"; exit 1; }
DIR=$(cat "$BASE/LATEST")
[ -d "$DIR" ] || DIR="$BASE/$(basename "$DIR")"
[ -d "$DIR" ] || { echo "备份目录不存在: $DIR"; exit 1; }
exec "$DIR/restore-router.sh" "$@"
EOF
	chmod 700 /mnt/data/RESTORE-ROUTER.sh

	# ---- UBI 小救援副本（配置+脚本，防 sda2 未挂载） ----
	if [ -d /mnt/ubi0_2 ]; then
		mkdir -p "$RESCUE" 2>/dev/null
		chmod 700 "$RESCUE" 2>/dev/null
		cp "$dir/config.tar.gz" "$RESCUE/" 2>/dev/null
		cp "$dir/restore-router.sh" "$dir/backup-router.sh" "$RESCUE/" 2>/dev/null
		cp -a "$dir/metadata" "$RESCUE/" 2>/dev/null
		(
			cd "$RESCUE" || exit 1
			sha256sum config.tar.gz restore-router.sh backup-router.sh metadata/* 2>/dev/null
		) > "$RESCUE/MANIFEST.sha256" 2>/dev/null
		cat > "$RESCUE/RESTORE-ROUTER.sh" <<'EOF'
#!/bin/sh
# 内部 UBI 小救援：sda2 未挂载时只能恢复配置；sda2 挂载后会用全量 overlay。
BASE=$(cd "$(dirname "$0")" 2>/dev/null && pwd)
if [ -f /mnt/data/router-backup/LATEST ]; then
	DIR=$(cat /mnt/data/router-backup/LATEST)
	[ -d "$DIR" ] && exec "$DIR/restore-router.sh" "$@"
fi
exec "$BASE/restore-router.sh" --config-only "$@"
EOF
		chmod 700 "$RESCUE/RESTORE-ROUTER.sh"
	fi

	log "备份完成：$dir"
	echo "备份完成：$dir"
	echo "一键恢复入口：/mnt/data/RESTORE-ROUTER.sh --yes --reboot"
	echo "内部救援副本：$RESCUE/RESTORE-ROUTER.sh"
}

case "$1" in
	backup) shift; do_backup "$@" ;;
	list)
		ls -1d "$ROOT"/router-backup-* 2>/dev/null || true
		[ -s "$ROOT/LATEST" ] && echo "LATEST: $(cat "$ROOT/LATEST")"
		;;
	verify)
		dir="${2:-$(latest_dir)}"
		[ -d "$dir" ] || die "备份目录不存在: $dir"
		[ -f "$dir/MANIFEST.sha256" ] || die "缺少 MANIFEST.sha256"
		(cd "$dir" && sha256sum -c MANIFEST.sha256)
		;;
	restore-latest)
		shift
		dir=$(latest_dir) || die "没有 LATEST 备份"
		exec /usr/sbin/router-restore.sh "$dir" "$@"
		;;
	arm-restore)
		dir=$(latest_dir) || die "没有 LATEST 备份"
		printf '%s\n' "$dir" > "$ROOT/RESTORE.request"
		chmod 600 "$ROOT/RESTORE.request"
		log "ARM restore request: $dir"
		echo "已写恢复请求：$ROOT/RESTORE.request"
		echo "下次开机时 router-restore 服务会先恢复再重启。"
		;;
	status)
		echo "ROOT=$ROOT"
		ls -1d "$ROOT"/router-backup-* 2>/dev/null | tail -5
		[ -s "$ROOT/LATEST" ] && echo "LATEST=$(cat "$ROOT/LATEST")"
		[ -s "$ROOT/RESTORE.request" ] && echo "RESTORE.request=$(cat "$ROOT/RESTORE.request")"
		[ -d "$RESCUE" ] && echo "RESCUE=$RESCUE"
		;;
	*) usage; exit 2 ;;
esac
