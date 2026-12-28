#!/bin/sh
# =============================================================================
# router-bin-flash.sh — 在线刷入 U-Boot .bin（写入 mtd14 / UBI 卷）
#
# 用法:
#   router-bin-flash.sh <id> --dry-run     # 只校验，不写
#   router-bin-flash.sh <id> --yes         # 快照 + 写入 + 刷后校验（不重启）
#   router-bin-flash.sh --rollback         # 回滚到上一次刷入前的 NAND 快照
#
# 安全设计:
#   - 刷前把当前 kernel/rootfs/rootfs_data 完整快照到 sda2
#   - 用 ubiupdatevol 在线更新（不 ubiformat，保留 UBI 其余结构）
#   - 刷后逐卷读回 sha256、挂载 rootfs_data 检查配置、检查 ubiblock/squashfs/FIT 魔数
#   - 任何一步失败自动回滚，且绝不自动重启
# =============================================================================
set -u

ROOT=/mnt/data/router-backup/bin
TOOLS=$ROOT/tools
LOG=/root/boot-logs/router-bin.log
STATUS=/var/run/router-bin.status
STEP=/var/run/router-bin.flash.step
LOCK=/var/run/router-bin.job.lock
PEB=131072
LEB=126976
KLEBS=34
RLEBS=567
DLEBS=1287

log() {
	printf '[%s] %s\n' "$(date '+%F %T')" "$*" >> "$LOG"
	logger -t router-bin "$*" 2>/dev/null
}
progress() { printf '%s\n' "$*" > "$STEP" 2>/dev/null; log "$*"; }
die() { log "ERROR: $*"; printf '{"state":"failed","error":"%s"}\n' "$*" > "$STATUS" 2>/dev/null; exit 1; }

ID=""; DRY=0; YES=0; ROLLBACK=0
while [ $# -gt 0 ]; do
	case "$1" in
		--dry-run) DRY=1; shift ;;
		--yes) YES=1; shift ;;
		--rollback) ROLLBACK=1; shift ;;
		-*) die "未知参数 $1" ;;
		*) ID="$1"; shift ;;
	esac
done

[ "$(id -u)" = "0" ] || die "需要 root"
[ -f "$TOOLS/ubi-check.lua" ] || die "缺少 ubi-check.lua"
for t in ubiupdatevol ubirsvol ubiblock ubinfo sha256sum dd mount umount jq fw_printenv; do
	command -v "$t" >/dev/null 2>&1 || die "缺少命令 $t"
done
MEMAVAIL=$(awk '/^MemAvailable:/{print $2}' /proc/meminfo 2>/dev/null)
[ -n "$MEMAVAIL" ] || MEMAVAIL=0
[ "$MEMAVAIL" -ge 204800 ] || die "内存不足（MemAvailable ${MEMAVAIL}kB < 200MB）"
FREE=$(df -Pm /mnt/data 2>/dev/null | awk 'NR==2{print $4}')
[ -n "$FREE" ] || FREE=0
[ "$FREE" -ge 900 ] || die "/mnt/data 可用 ${FREE}MB，至少需要 900MB"

exec 9>"$LOCK"
flock -n 9 || die "已有刷机/备份任务在运行"

# ---------------------------------------------------------------------------
# 回滚模式
# ---------------------------------------------------------------------------
rollback_volumes() {
	SRC="$1"
	[ -f "$SRC/kernel.bin" ] && [ -f "$SRC/rootfs.bin" ] && [ -f "$SRC/rootfs_data.bin" ] || return 1
	progress "回滚: 恢复 kernel"
	ubiupdatevol /dev/ubi0_0 "$SRC/kernel.bin" || return 1
	progress "回滚: 恢复 rootfs"
	ubiupdatevol /dev/ubi0_1 "$SRC/rootfs.bin" || return 1
	progress "回滚: 恢复 rootfs_data"
	ubirsvol /dev/ubi0 -N rootfs_data -S "$DLEBS" || return 1
	ubiupdatevol /dev/ubi0_2 "$SRC/rootfs_data.bin" || return 1
	ubirsvol /dev/ubi0 -N rootfs_data -S "$DLEBS" || true
	sync
	progress "回滚: 校验哈希"
	K=$(sha256sum "$SRC/kernel.bin" | awk '{print $1}')
	R=$(sha256sum "$SRC/rootfs.bin" | awk '{print $1}')
	D=$(sha256sum "$SRC/rootfs_data.bin" | awk '{print $1}')
	[ "$(dd if=/dev/ubi0_0 bs=1M 2>/dev/null | sha256sum | awk '{print $1}')" = "$K" ] || return 1
	[ "$(dd if=/dev/ubi0_1 bs=1M 2>/dev/null | sha256sum | awk '{print $1}')" = "$R" ] || return 1
	[ "$(dd if=/dev/ubi0_2 bs=1M 2>/dev/null | sha256sum | awk '{print $1}')" = "$D" ] || return 1
	return 0
}

if [ "$ROLLBACK" = "1" ]; then
	REC=$(cat "$ROOT/FLASH-LAST" 2>/dev/null)
	[ -n "$REC" ] && [ -d "$REC/rollback" ] || die "没有可用的刷前快照"
	progress "开始回滚到刷前快照 $REC"
	if rollback_volumes "$REC/rollback"; then
		printf '{"state":"rolled-back","snapshot":"%s","reboot_required":true}\n' "$REC" > "$STATUS"
		progress "回滚完成，请重启"
		exit 0
	fi
	printf '{"state":"rollback-failed","snapshot":"%s"}\n' "$REC" > "$STATUS"
	die "回滚失败，请勿重启并立即救援"
fi

# ---------------------------------------------------------------------------
# 解析并校验刷机包
# ---------------------------------------------------------------------------
[ -n "$ID" ] || die "缺少 id"
case "$ID" in */*|*..*) die "非法 id" ;; esac
DIR="$ROOT/$ID"
[ -d "$DIR" ] || die "刷机包不存在: $DIR"
BIN=$(ls -1 "$DIR"/*.bin 2>/dev/null | head -1)
[ -f "$BIN" ] || die "找不到 .bin"
PARTS="$DIR/parts"
[ -f "$PARTS/kernel.bin" ] && [ -f "$PARTS/rootfs.bin" ] && [ -f "$PARTS/rootfs_data.ubifs" ] || {
	progress "parts 缺失，从 .bin 提取"
	mkdir -p "$PARTS"
	lua "$TOOLS/ubi-extract.lua" "$BIN" "$PARTS" >> "$LOG" 2>&1 || die "从 .bin 提取卷失败"
}
progress "校验 .bin 与 parts"
lua "$TOOLS/ubi-check.lua" "$BIN" >/tmp/rbin-check.out 2>&1 || die "ubi-check 失败: $(tail -1 /tmp/rbin-check.out)"
[ -f "$DIR/SHA256SUMS" ] || die "缺少 SHA256SUMS"
# 只校验本次要写 NAND 的 .bin + parts；payload 由首启恢复时单独校验，避免刷机前多读 2GB
for f in "$(basename "$BIN")" parts/kernel.bin parts/rootfs.bin parts/rootfs_data.ubifs; do
	EXP=$(awk -v f="$f" '$2 == f { print $1; exit }' "$DIR/SHA256SUMS")
	ACT=$(sha256sum "$DIR/$f" 2>/dev/null | awk '{print $1}')
	[ -n "$EXP" ] && [ "$EXP" = "$ACT" ] || die "SHA256 不匹配: $f"
done
[ "$(stat -c %s "$PARTS/kernel.bin")" = "4317184" ] || die "kernel.bin 大小异常"
[ "$(stat -c %s "$PARTS/rootfs.bin")" = "71995392" ] || die "rootfs.bin 大小异常"
IMG_SIZE=$(stat -c %s "$PARTS/rootfs_data.ubifs")
[ "$IMG_SIZE" -gt 0 ] && [ "$IMG_SIZE" -le 163418112 ] || die "rootfs_data.ubifs 大小异常"
USED_LEBS=$(( (IMG_SIZE + LEB - 1) / LEB ))

# 当前卷检查
[ "$(cat /sys/class/ubi/ubi0_0/name 2>/dev/null)" = "kernel" ] || die "当前 kernel 卷异常"
[ "$(cat /sys/class/ubi/ubi0_1/name 2>/dev/null)" = "rootfs" ] || die "当前 rootfs 卷异常"
[ "$(cat /sys/class/ubi/ubi0_2/name 2>/dev/null)" = "rootfs_data" ] || die "当前 rootfs_data 卷异常"
BAD0=$(cat /sys/class/mtd/mtd14/bad_blocks 2>/dev/null)
[ -n "$BAD0" ] || BAD0=0

if [ "$DRY" = "1" ]; then
	printf '{"state":"dry-run-ok","id":"%s","bin":"%s","part_lebs":%d,"bad_blocks":%s}\n' \
		"$ID" "$(basename "$BIN")" "$USED_LEBS" "$BAD0" > "$STATUS"
	log "dry-run OK id=$ID used_lebs=$USED_LEBS bad_blocks=$BAD0"
	echo "DRY-RUN OK"
	exit 0
fi

# ---------------------------------------------------------------------------
# 刷前快照（sda2，约 240MB）
# ---------------------------------------------------------------------------
TS=$(date +%Y%m%d-%H%M%S)
SNAP="$ROOT/flash-$TS"
mkdir -p "$SNAP/rollback" || die "无法创建快照目录"
progress "刷前快照: 卸载 /mnt/ubi0_2"
if grep -q ' /mnt/ubi0_2 ' /proc/mounts 2>/dev/null; then
	umount /mnt/ubi0_2 2>/dev/null || umount -l /mnt/ubi0_2 2>/dev/null || die "无法卸载 /mnt/ubi0_2"
fi
[ -d /mnt/ubi0_2 ] && ! grep -q ' /mnt/ubi0_2 ' /proc/mounts 2>/dev/null || true

progress "刷前快照: kernel/rootfs/rootfs_data"
dd if=/dev/ubi0_0 of="$SNAP/rollback/kernel.bin" bs=1M 2>>"$LOG" || die "快照 kernel 失败"
dd if=/dev/ubi0_1 of="$SNAP/rollback/rootfs.bin" bs=1M 2>>"$LOG" || die "快照 rootfs 失败"
dd if=/dev/ubi0_2 of="$SNAP/rollback/rootfs_data.bin" bs=1M 2>>"$LOG" || die "快照 rootfs_data 失败"
[ "$(stat -c %s "$SNAP/rollback/kernel.bin")" = "4317184" ] || die "快照 kernel 长度异常"
[ "$(stat -c %s "$SNAP/rollback/rootfs.bin")" = "71995392" ] || die "快照 rootfs 长度异常"
[ "$(stat -c %s "$SNAP/rollback/rootfs_data.bin")" = "163418112" ] || die "快照 rootfs_data 长度异常"
fw_printenv > "$SNAP/uboot-env.txt" 2>/dev/null
cat /sys/class/mtd/mtd14/bad_blocks > "$SNAP/bad_blocks" 2>/dev/null
(
	cd "$SNAP/rollback" || exit 1
	sha256sum kernel.bin rootfs.bin rootfs_data.bin
) > "$SNAP/SHA256SUMS" 2>/dev/null
jq -n --arg id "$ID" --arg bin "$(basename "$BIN")" --arg snap "$SNAP" \
	--argjson created "$(date +%s)" --argjson used "$USED_LEBS" \
	'{id:$id,bin:$bin,snapshot:$snap,created:$created,rootfs_data_lebs:$used}' \
	> "$SNAP/record.json"
printf '%s\n' "$SNAP" > "$ROOT/FLASH-LAST"

# ---------------------------------------------------------------------------
# 写入（在线 ubiupdatevol）
# ---------------------------------------------------------------------------
progress "移除 /rom ubiblock（之后 /rom 不可再用）"
if [ -e /dev/ubiblock0_1 ]; then
	ubiblock -r /dev/ubi0_1 >>"$LOG" 2>&1 || die "移除 ubiblock 失败，未写入任何卷"
fi

progress "写入 kernel 卷"
ubiupdatevol /dev/ubi0_0 "$PARTS/kernel.bin" >>"$LOG" 2>&1 || { log "kernel 写入失败，回滚"; rollback_volumes "$SNAP/rollback"; die "kernel 写入失败"; }

progress "写入 rootfs 卷"
ubiupdatevol /dev/ubi0_1 "$PARTS/rootfs.bin" >>"$LOG" 2>&1 || { log "rootfs 写入失败，回滚"; rollback_volumes "$SNAP/rollback"; die "rootfs 写入失败"; }

progress "写入 rootfs_data 卷"
ubirsvol /dev/ubi0 -N rootfs_data -S "$DLEBS" >>"$LOG" 2>&1 || { rollback_volumes "$SNAP/rollback"; die "调整 rootfs_data 大小失败"; }
ubiupdatevol /dev/ubi0_2 "$PARTS/rootfs_data.ubifs" >>"$LOG" 2>&1 || { log "rootfs_data 写入失败，回滚"; rollback_volumes "$SNAP/rollback"; die "rootfs_data 写入失败"; }
ubirsvol /dev/ubi0 -N rootfs_data -S "$DLEBS" >>"$LOG" 2>&1 || true
sync

# ---------------------------------------------------------------------------
# 刷后最后验证
# ---------------------------------------------------------------------------
verify_all() {
	local k r d
	[ "$(cat /sys/class/ubi/ubi0_0/name)" = "kernel" ] || return 1
	[ "$(cat /sys/class/ubi/ubi0_1/name)" = "rootfs" ] || return 1
	[ "$(cat /sys/class/ubi/ubi0_2/name)" = "rootfs_data" ] || return 1
	[ "$(cat /sys/class/ubi/ubi0_2/data_bytes)" = "163418112" ] || return 1

	k=$(sha256sum "$PARTS/kernel.bin" | awk '{print $1}')
	r=$(sha256sum "$PARTS/rootfs.bin" | awk '{print $1}')
	d=$(sha256sum "$PARTS/rootfs_data.ubifs" | awk '{print $1}')
	[ "$(dd if=/dev/ubi0_0 bs=1M 2>/dev/null | sha256sum | awk '{print $1}')" = "$k" ] || return 1
	[ "$(dd if=/dev/ubi0_1 bs=1M 2>/dev/null | sha256sum | awk '{print $1}')" = "$r" ] || return 1
	[ "$(dd if=/dev/ubi0_2 bs=1M count=$(( (IMG_SIZE + 1048575) / 1048576 )) 2>/dev/null | head -c "$IMG_SIZE" | sha256sum | awk '{print $1}')" = "$d" ] || return 1

	# kernel FIT / rootfs squashfs 魔数（直接读卷，避免 ubiblock 与旧 /rom 挂载冲突）
	[ "$(dd if=/dev/ubi0_0 bs=4 count=1 2>/dev/null | hexdump -v -e '1/1 "%02x"')" = "d00dfeed" ] || return 1
	[ "$(dd if=/dev/ubi0_1 bs=4 count=1 2>/dev/null | hexdump -v -e '1/1 "%02x"')" = "68737173" ] || return 1

	# 挂载新 rootfs_data 检查配置
	mkdir -p /mnt/rbin-verify
	umount /mnt/rbin-verify 2>/dev/null
	mount -t ubifs -o ro /dev/ubi0_2 /mnt/rbin-verify >>"$LOG" 2>&1 || return 1
	for p in \
		etc/config/network etc/config/fstab \
		etc/init.d/router-bin-postflash usr/sbin/router-bin-postflash.sh \
		www/luci-static/resources/view/router_backup/overview.js \
		usr/libexec/rpcd/luci.router_backup \
		etc/router-bin/manifest.json etc/router-bin/fstab.usb-overlay; do
		[ -e "/mnt/rbin-verify/$p" ] || { log "缺少关键配置 $p"; umount /mnt/rbin-verify; return 1; }
	done
	for p in etc/config/mwan3 etc/config/cloudflared etc/cloudflared; do
		[ -e "/mnt/rbin-verify/$p" ] || log "WARN 可选配置缺失 $p（不影响启动）"
	done
	jq -e . /mnt/rbin-verify/etc/router-bin/manifest.json >/dev/null 2>&1 || { umount /mnt/rbin-verify; return 1; }
	uci -c /mnt/rbin-verify/etc/config show network >/dev/null 2>&1 || { umount /mnt/rbin-verify; return 1; }
	LANIP=$(uci -c /mnt/rbin-verify/etc/config get network.lan.ipaddr 2>/dev/null)
	[ -n "$LANIP" ] || log "WARN network.lan.ipaddr 为空（若 LAN 为 DHCP 可忽略）"
	# 确认 sda1 overlay 在 .bin 配置里被禁用
	i=0; found=0
	while uci -c /mnt/rbin-verify/etc/config -q get "fstab.@mount[$i]" >/dev/null 2>&1; do
		t=$(uci -c /mnt/rbin-verify/etc/config get "fstab.@mount[$i].target" 2>/dev/null)
		if [ "$t" = "/overlay" ]; then
			found=1
			e=$(uci -c /mnt/rbin-verify/etc/config get "fstab.@mount[$i].enabled" 2>/dev/null)
			[ "$e" = "0" ] || { log "fstab overlay 未禁用"; umount /mnt/rbin-verify; return 1; }
		fi
		i=$((i + 1))
	done
	[ "$found" = "1" ] || { log "fstab 没有 /overlay 段"; umount /mnt/rbin-verify; return 1; }
	umount /mnt/rbin-verify 2>/dev/null

	# U-Boot env / 坏块未变
	[ "$(fw_printenv 2>/dev/null | sha256sum | awk '{print $1}')" = "$(sha256sum "$SNAP/uboot-env.txt" 2>/dev/null | awk '{print $1}')" ] || return 1
	[ "$(cat /sys/class/mtd/mtd14/bad_blocks)" = "$BAD0" ] || return 1
	return 0
}

progress "刷后最后验证（卷哈希/配置/魔数/UBoot env/坏块）"
if verify_all; then
	{
		echo "verified_at=$(date '+%F %T')"
		echo "id=$ID"
		echo "bin=$(basename "$BIN")"
		echo "snapshot=$SNAP"
		echo "rootfs_data_lebs=$USED_LEBS"
	} > "$DIR/FLASH-VERIFIED"
	jq -n --arg id "$ID" --arg snap "$SNAP" --argjson at "$(date +%s)" \
		'{state:"verified",id:$id,snapshot:$snap,verified_at:$at,reboot_required:true}' > "$STATUS"
	progress "VERIFIED: 可以重启（不会自动重启）"
	echo "FLASH-VERIFIED"
	exit 0
fi

progress "刷后验证失败，自动回滚"
if rollback_volumes "$SNAP/rollback"; then
	jq -n --arg id "$ID" --arg snap "$SNAP" '{state:"rolled-back",id:$id,snapshot:$snap,reboot_required:true}' > "$STATUS"
	progress "已回滚到刷前状态；请检查日志，勿重启前确认"
	echo "ROLLED-BACK"
	exit 2
fi
jq -n --arg id "$ID" '{state:"rollback-failed",id:$id}' > "$STATUS"
die "刷后校验失败且回滚失败，请立即用 U-Boot 恢复"
