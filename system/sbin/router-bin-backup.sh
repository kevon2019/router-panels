#!/bin/sh
# =============================================================================
# router-bin-backup.sh — 一键生成 U-Boot 可刷的裸 UBI 刷机包 (.bin)
#
# 产物目录: /mnt/data/router-backup/bin/<ID>/
#   <ID>.bin                 裸 UBI 镜像（U-Boot 网页刷机用）
#   parts/kernel.bin         在线刷入用（从 UBI 卷提取）
#   parts/rootfs.bin
#   parts/rootfs_data.ubifs  配置快照（/etc、/www、自定义面板、CF/mwan3/openbox/dsh 配置）
#   payload.tar           完整 overlay 运行时（DSH/OpenBox/Node 等），首启恢复到 sda1
#   manifest.json / SHA256SUMS / README-U-BOOT.txt
#
# 用法: router-bin-backup.sh [--no-payload] [--id ID]
# =============================================================================
set -u

ROOT=/mnt/data/router-backup/bin
TOOLS=$ROOT/tools
LOG=/root/boot-logs/router-bin.log
PROGRESS=/var/run/router-bin.progress
ID=""
WITH_PAYLOAD=1

mkdir -p /root/boot-logs "$ROOT" 2>/dev/null

log() {
	printf '[%s] %s\n' "$(date '+%F %T')" "$*" >> "$LOG"
	logger -t router-bin "$*" 2>/dev/null
}
progress() {
	printf '%s|%s\n' "$(date '+%s')" "$*" > "$PROGRESS.tmp.$$" 2>/dev/null && mv "$PROGRESS.tmp.$$" "$PROGRESS" 2>/dev/null
	log "$*"
}
die() { log "ERROR: $*"; progress "FAILED: $*"; exit 1; }

while [ $# -gt 0 ]; do
	case "$1" in
		--no-payload) WITH_PAYLOAD=0; shift ;;
		--id) ID="$2"; shift 2 ;;
		*) die "未知参数: $1" ;;
	esac
done

[ -x "$TOOLS/mkfs.ubifs" ] || die "缺少 $TOOLS/mkfs.ubifs"
[ -x "$TOOLS/ubi-check.lua" ] || [ -f "$TOOLS/ubi-check.lua" ] || die "缺少 ubi-check.lua"
command -v lua >/dev/null 2>&1 || die "缺少 lua"
command -v ubinize >/dev/null 2>&1 || die "缺少 ubinize"
command -v jq >/dev/null 2>&1 || die "缺少 jq"
[ -c /dev/ubi0_0 ] && [ -c /dev/ubi0_1 ] && [ -c /dev/ubi0_2 ] || die "UBI 卷设备不存在"
grep -q '"rootfs"' /proc/mtd 2>/dev/null || grep -q 'mtd14' /proc/mtd 2>/dev/null || die "找不到 rootfs mtd 分区"
[ -x /usr/sbin/router-bin-postflash.sh ] || die "缺少 /usr/sbin/router-bin-postflash.sh"
[ -f /usr/sbin/router-bin-postflash.sh ] || die "缺少 postflash 脚本"

[ -n "$ID" ] || ID="router-bin-$(date +%Y%m%d-%H%M%S)"
case "$ID" in
	router-bin-*) ;;
	*) die "非法 ID: $ID" ;;
esac
case "$ID" in */*|*..*) die "非法 ID: $ID" ;; esac

FREE=$(df -Pm /mnt/data 2>/dev/null | awk 'NR==2{print $4}')
[ -n "$FREE" ] || FREE=0
if [ "$WITH_PAYLOAD" = "1" ]; then
	[ "$FREE" -ge 3600 ] || die "/mnt/data 可用 ${FREE}MB，含 payload 至少需要 3600MB"
else
	[ "$FREE" -ge 900 ] || die "/mnt/data 可用 ${FREE}MB，至少需要 900MB"
fi

WORK="$ROOT/.work-$ID"
rm -rf "$WORK"
mkdir -p "$WORK/parts" "$WORK/stage" || die "无法创建工作目录"
trap 'rm -rf "$WORK" 2>/dev/null' EXIT INT TERM

log "=== 开始生成 U-Boot 刷机包 $ID ==="
progress "读取 UBI 卷信息"
KBYTES=$(cat /sys/class/ubi/ubi0_0/data_bytes 2>/dev/null)
RBYTES=$(cat /sys/class/ubi/ubi0_1/data_bytes 2>/dev/null)
[ "$KBYTES" = "4317184" ] || die "kernel 卷大小异常: ${KBYTES:-?}"
[ "$RBYTES" = "71995392" ] || die "rootfs 卷大小异常: ${RBYTES:-?}"

progress "导出 kernel / rootfs 卷"
dd if=/dev/ubi0_0 of="$WORK/parts/kernel.bin" bs=1M 2>>"$LOG" || die "导出 kernel 失败"
dd if=/dev/ubi0_1 of="$WORK/parts/rootfs.bin" bs=1M 2>>"$LOG" || die "导出 rootfs 失败"
[ "$(stat -c %s "$WORK/parts/kernel.bin")" = "$KBYTES" ] || die "kernel 导出长度不一致"
[ "$(stat -c %s "$WORK/parts/rootfs.bin")" = "$RBYTES" ] || die "rootfs 导出长度不一致"

# ---------------------------------------------------------------------------
# 1) 生成配置快照 stage（/etc /www 自定义面板 /usr 自定义脚本 /opt/open-box 配置等）
# ---------------------------------------------------------------------------
progress "收集 overlay 配置（白名单顶层，排除 iStore/Docker/重型运行时）"
EX="$WORK/exclude.list"
cat > "$EX" <<'EOF'
www/RcloneNg
www/rclone-webui-react
www/ariang
usr/libexec/linkeasefull
opt/open-box/bin
root/.dsh/attachments
root/.dsh/sessions
root/.dsh/logs
root/.dsh/storages
# 配置卷只保留配置与脚本：历史日志/DSH 升级缓存/审计样例不进 .bin（payload 与系统全量备份仍完整包含）
root/boot-logs
root/dsh-ws1/.dsh-upgrade
root/dsh-ws1/istore-audit
EOF
# /usr/bin /usr/sbin 只收小程序（cloudflared 例外），iStore 大二进制不进 .bin
find /rom/overlay/upper/usr/bin /rom/overlay/upper/usr/sbin -xdev -type f -size +1048576c 2>/dev/null \
	| sed 's|^/rom/overlay/upper/||' \
	| grep -v '^usr/bin/cloudflared$' >> "$EX"
sort -u "$EX" > "$EX.tmp" && mv "$EX.tmp" "$EX"

# 配置快照白名单（重型运行时 /mnt/apps、/opt/open-box/bin、/opt/alpine-root 由 payload 负责）
TOP="etc www usr/local usr/lib/lua usr/libexec usr/share usr/bin usr/sbin opt/open-box root/.dsh root/dsh-ws1 root/boot-logs data/vendor"
mkdir -p "$WORK/stage/usr/lib/opkg" 2>/dev/null
cp -f /rom/overlay/upper/usr/lib/opkg/status "$WORK/stage/usr/lib/opkg/status" 2>/dev/null

# 保存 opaque 目录 xattr（tar 不带 xattr，单独应用）
# 只扫描会被打进 .bin / payload 的路径，避开 /opt/docker（7GB+）
SCAN=""
for p in $TOP opt/open-box/bin opt/alpine-root opt/nodejs mnt/apps usr/lib; do
	[ -e "/rom/overlay/upper/$p" ] && SCAN="$SCAN rom/overlay/upper/$p"
done
OPAQUE="$WORK/opaque.list"
( cd / && getfattr -R -d -m 'trusted.overlay.opaque' $SCAN 2>/dev/null ) \
	| awk '/^# file: /{p=substr($0,9)} /^trusted.overlay.opaque=/{v=$0; sub(/^trusted.overlay.opaque=/,"",v); gsub(/"/,"",v); print p"\t"v}' \
	> "$OPAQUE"
[ -s "$OPAQUE" ] || log "WARN: 没有找到 opaque xattr"

tar --no-xattrs -C /rom/overlay/upper -cf "$WORK/overlay.tar" -X "$EX" $TOP 2>>"$LOG" \
	|| die "打包 overlay 配置失败"
tar --no-xattrs -C "$WORK/stage" -xpf "$WORK/overlay.tar" 2>>"$LOG" \
	|| die "展开 overlay 配置失败"
rm -f "$WORK/overlay.tar"

# 应用 opaque xattr
if [ -s "$OPAQUE" ]; then
	while IFS="$(printf '\t')" read -r p v; do
		[ -n "$p" ] || continue
		rel=${p#rom/overlay/upper/}
		[ -n "$rel" ] || continue
		[ -e "$WORK/stage/$rel" ] || continue
		setfattr -n trusted.overlay.opaque -v "$v" "$WORK/stage/$rel" 2>/dev/null
	done < "$OPAQUE"
fi

STAGE="$WORK/stage"
[ -f "$STAGE/etc/config/fstab" ] || die "stage 缺少 /etc/config/fstab"
mkdir -p "$STAGE/etc/router-bin" "$STAGE/etc/rc.d" || die "无法创建 router-bin 目录"

# 保存原始 fstab（sda1 作为 overlay），首启切换时使用
cp -f "$STAGE/etc/config/fstab" "$STAGE/etc/router-bin/fstab.usb-overlay" || die "保存 fstab 失败"
cp -f "$OPAQUE" "$STAGE/etc/router-bin/opaque.list" 2>/dev/null || : > "$STAGE/etc/router-bin/opaque.list"

# 在 .bin 的配置里禁用 sda1→/overlay，改用 NAND rootfs_data 启动；
# sda2→/mnt/data 保持启用（Docker/iStore 数据还在）。
progress "调整 fstab：首次启动使用 NAND 配置"
i=0
while uci -c "$STAGE/etc/config" -q get "fstab.@mount[$i]" >/dev/null 2>&1; do
	t=$(uci -c "$STAGE/etc/config" get "fstab.@mount[$i].target" 2>/dev/null)
	if [ "$t" = "/overlay" ]; then
		uci -c "$STAGE/etc/config" set "fstab.@mount[$i].enabled=0"
	fi
	i=$((i + 1))
done
uci -c "$STAGE/etc/config" commit fstab 2>/dev/null || die "提交 fstab 失败"
grep -q "option target '/mnt/data'" "$STAGE/etc/config/fstab" || log "WARN: fstab 中 /mnt/data 挂载不存在"

# 首启恢复引擎
cp -f /usr/sbin/router-bin-postflash.sh "$STAGE/usr/sbin/router-bin-postflash.sh" || die "复制 postflash 失败"
chmod 755 "$STAGE/usr/sbin/router-bin-postflash.sh" 2>/dev/null
mkdir -p "$STAGE/etc/init.d"
cp -f /etc/init.d/router-bin-postflash "$STAGE/etc/init.d/router-bin-postflash" 2>/dev/null \
	|| cp -f /root/dsh-ws1/router-bin/etc-init.d-router-bin-postflash "$STAGE/etc/init.d/router-bin-postflash" \
	|| die "复制 init 脚本失败"
chmod 755 "$STAGE/etc/init.d/router-bin-postflash" 2>/dev/null
ln -sf ../init.d/router-bin-postflash "$STAGE/etc/rc.d/S02router-bin-postflash"

touch "$STAGE/etc/router-bin/auto-restore"
RELEASE=$(sed -n "s/^DISTRIB_REVISION='\(.*\)'/\1/p" /etc/openwrt_release 2>/dev/null)
[ -n "$RELEASE" ] || RELEASE="QWRT"
jq -n --arg id "$ID" --argjson created "$(date +%s)" --arg release "$RELEASE" \
	--arg payload "payload.tar" \
	'{id:$id,created:$created,release:$release,payload:$payload,auto_restore:true,
	  volumes:{kernel_lebs:34,rootfs_lebs:567,rootfs_data_lebs:1287},
	  note:"Config snapshot; heavy runtime payload restored on first boot from sda2."}' \
	> "$STAGE/etc/router-bin/manifest.json" || die "写 manifest 失败"

# ---------------------------------------------------------------------------
# 2) 生成 rootfs_data UBIFS 并封装成裸 UBI 镜像
# ---------------------------------------------------------------------------
progress "生成配置 UBIFS（最多 1287 LEB）"
"$TOOLS/mkfs.ubifs" -r "$STAGE" -m 2048 -e 126976 -c 1287 -x zlib \
	-o "$WORK/parts/rootfs_data.ubifs" >> "$LOG" 2>&1 || die "mkfs.ubifs 失败（配置可能超过 163MB）"
RDSIZE=$(stat -c %s "$WORK/parts/rootfs_data.ubifs" 2>/dev/null)
[ -n "$RDSIZE" ] && [ "$RDSIZE" -lt 163418112 ] || die "rootfs_data.ubifs 超过 1287 LEB"
USED_LEBS=$(( (RDSIZE + 126975) / 126976 ))
log "rootfs_data.ubifs: ${RDSIZE} bytes (${USED_LEBS} LEBs)"

progress "封装 UBI 镜像"
CFG="$WORK/ubinize.cfg"
cat > "$CFG" <<EOF
[kernel]
mode=ubi
image=$WORK/parts/kernel.bin
vol_id=0
vol_type=dynamic
vol_name=kernel
vol_size=4317184

[rootfs]
mode=ubi
image=$WORK/parts/rootfs.bin
vol_id=1
vol_type=dynamic
vol_name=rootfs
vol_size=71995392

[rootfs_data]
mode=ubi
image=$WORK/parts/rootfs_data.ubifs
vol_id=2
vol_type=dynamic
vol_name=rootfs_data
vol_size=163418112
EOF
BINNAME="QWRT-tplink_7tr13090-squashfs-nand-factory-$ID.bin"
ubinize -o "$WORK/$BINNAME" -p 128KiB -m 2048 -s 2048 -O 2048 -e 0 -x 1 "$CFG" >> "$LOG" 2>&1 \
	|| die "ubinize 失败"

progress "校验 .bin 结构与卷表"
lua "$TOOLS/ubi-check.lua" "$WORK/$BINNAME" > "$WORK/check.txt" 2>&1
CHK=$?
cat "$WORK/check.txt" >> "$LOG"
[ "$CHK" -eq 0 ] || die "生成的 .bin 校验失败，详见 $LOG"
grep -q '^RESULT: OK' "$WORK/check.txt" || die "生成的 .bin 校验未通过"

# ---------------------------------------------------------------------------
# 3) 可选：完整运行时 payload（sda1 被重置时首启恢复）
# ---------------------------------------------------------------------------
PAYLOAD_NOTE="未生成（--no-payload）"
if [ "$WITH_PAYLOAD" = "1" ]; then
	progress "打包运行时 payload（DSH/OpenBox/Node，约 2GB，未压缩）"
	PEX="$WORK/payload.exclude"
	cat > "$PEX" <<'EOF'
www/RcloneNg
www/rclone-webui-react
www/ariang
usr/libexec/linkeasefull
root/.dsh/attachments
root/.dsh/sessions
root/.dsh/logs
root/.dsh/storages
EOF
	find /rom/overlay/upper/usr/bin /rom/overlay/upper/usr/sbin -xdev -type f -size +1048576c 2>/dev/null \
		| sed 's|^/rom/overlay/upper/||' | grep -v '^usr/bin/cloudflared$' >> "$PEX"
	sort -u "$PEX" > "$PEX.tmp" && mv "$PEX.tmp" "$PEX"
	TOP2="etc www usr/local usr/lib/lua usr/libexec usr/share usr/bin usr/sbin usr/lib/opkg/status \
		opt/open-box root/.dsh root/dsh-ws1 root/boot-logs data/vendor \
		mnt/apps/dsh mnt/apps/node24 mnt/apps/node2490 mnt/apps/musl mnt/apps/lib"
	/bin/tar --no-xattrs -c -C /rom/overlay/upper -f "$WORK/payload.tar" -X "$PEX" $TOP2 >> "$LOG" 2>&1 \
		|| die "打包 payload 失败"
	Psize=$(stat -c %s "$WORK/payload.tar" 2>/dev/null)
	[ -n "$Psize" ] && [ "$Psize" -gt 1024 ] || die "payload 为空"
	( cd "$WORK" && sha256sum payload.tar > payload.tar.sha256 ) || die "payload 哈希失败"
	PAYLOAD_NOTE="$Psize bytes"
	log "payload.tar: $Psize bytes"
fi

# ---------------------------------------------------------------------------
# 4) 发布
# ---------------------------------------------------------------------------
progress "发布产物"
DEST="$ROOT/$ID"
mkdir -p "$DEST/parts" || die "无法创建 $DEST"
mv -f "$WORK/$BINNAME" "$DEST/" || die "移动 .bin 失败"
mv -f "$WORK/parts/kernel.bin" "$WORK/parts/rootfs.bin" "$WORK/parts/rootfs_data.ubifs" "$DEST/parts/" || die "移动 parts 失败"
cp -f "$WORK/opaque.list" "$DEST/opaque.list" 2>/dev/null
[ -f "$WORK/payload.tar" ] && mv -f "$WORK/payload.tar" "$WORK/payload.tar.sha256" "$DEST/"

cat > "$DEST/README-U-BOOT.txt" <<EOF
QWRT tplink_7tr13090 U-Boot 刷机包
=================================
ID:        $ID
生成时间:  $(date '+%F %T')
固件:      $RELEASE
镜像:      $BINNAME
大小:      $(stat -c %s "$DEST/$BINNAME" 2>/dev/null) bytes
SHA256:    $(sha256sum "$DEST/$BINNAME" | awk '{print $1}')
payload:   $PAYLOAD_NOTE

组成（裸 UBI，PEB=128KiB，与原厂工厂包同格式）:
  - layout 2 PEB
  - kernel dynamic 34 LEB  (FIT: Linux 5.4.213 + DTB)
  - rootfs dynamic 567 LEB (squashfs, ubiblock 挂 /rom)
  - rootfs_data dynamic 1287 LEB (UBIFS: /etc、/www、面板、CF/mwan3、恢复引擎)

U-Boot 网页刷入:
  1. 断电，按住复位键上电，进入 U-Boot 恢复网页（通常 http://192.168.1.1）。
  2. 电脑设为 192.168.1.2/24，网线接 LAN。
  3. 选择本目录的 .bin 上传并刷写，全程不要断电。
  4. 刷完自动重启：第一次启动用 NAND 配置；
     - 若 U 盘 sda1 的 overlay 还在，会切回它并再重启一次（保留刷入前状态）；
     - 若 sda1 已被重置，会从 sda2 的 payload.tar 恢复到 sda1 并再重启一次；
     - 若 payload 不存在，则保持 NAND 配置运行（面板配置在，重型运行时需另装）。

注意:
  - 只写 mtd14 "rootfs"，不动 U-Boot / ART / MAC / 校准分区。
  - U 盘 sda2 的 /mnt/data（Docker/iStore 数据）不被刷写。
  - 刷机前请在 LuCI 页面执行“一键刷入”，它会自动快照 NAND 并做刷后校验。
EOF

RAWSHA=$(sha256sum "$DEST/$BINNAME" | awk '{print $1}')
PSHA=""
[ -f "$DEST/payload.tar" ] && PSHA=$(sha256sum "$DEST/payload.tar" | awk '{print $1}')
jq -n --arg id "$ID" --arg bin "$BINNAME" --arg sha "$RAWSHA" --arg rel "$RELEASE" \
	--arg psha "$PSHA" --argjson created "$(date +%s)" \
	--argjson size "$(stat -c %s "$DEST/$BINNAME")" \
	--argjson k "$(stat -c %s "$DEST/parts/kernel.bin")" \
	--argjson r "$(stat -c %s "$DEST/parts/rootfs.bin")" \
	--argjson d "$(stat -c %s "$DEST/parts/rootfs_data.ubifs")" \
	--argjson payload "$([ -f "$DEST/payload.tar" ] && echo true || echo false)" \
	'{id:$id,created:$created,release:$rel,bin:$bin,size:$size,sha256:$sha,
	  volumes:{kernel:34,rootfs:567,rootfs_data:1287},
	  parts:{kernel:$k,rootfs:$r,rootfs_data:$d},
	  payload:$payload,payload_sha256:$psha,auto_restore:true}' \
	> "$DEST/manifest.json" || die "写 sidecar manifest 失败"

(
	cd "$DEST" || exit 1
	sha256sum "$BINNAME" parts/kernel.bin parts/rootfs.bin parts/rootfs_data.ubifs 2>/dev/null
	[ -f payload.tar ] && sha256sum payload.tar 2>/dev/null
	[ -f opaque.list ] && sha256sum opaque.list 2>/dev/null
	sha256sum manifest.json 2>/dev/null
) > "$DEST/SHA256SUMS" 2>/dev/null

printf '%s\n' "$DEST" > "$ROOT/LATEST"
rm -rf "$WORK"
trap - EXIT INT TERM
progress "DONE: $DEST"
log "=== 完成 $DEST ==="
echo "OK $DEST"
exit 0
