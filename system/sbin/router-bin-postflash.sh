#!/bin/sh
# =============================================================================
# router-bin-postflash.sh — U-Boot .bin 刷入后的首启恢复引擎
#
# 触发: /etc/init.d/router-bin-postflash (S02) 在 NAND 配置启动时后台调用
# 条件: /etc/router-bin/auto-restore 存在
# 行为:
#   1) U 盘 sda1 上已有有效 overlay（/upper/etc/config/network）:
#      只把 NAND fstab 切回 sda1 overlay，重启（保留刷入前状态，不复制数据）
#   2) sda1 为空/被重置，且 sda2 有 payload.tar.gz:
#      校验 payload → 解压到 /upper.new → 校验关键文件 → 原子替换 /upper
#      → 切回 sda1 overlay → 重启（恢复备份里的完整运行时/面板）
#   3) 两者都没有: 留在 NAND 配置模式，记录日志，不重启
#
# 安全: 解压失败/校验失败绝不替换 upper，也不重启；旧 upper 保留为 upper.old-*
# =============================================================================
set -u

MARK=/etc/router-bin/auto-restore
META=/etc/router-bin/manifest.json
FSTAB_ORIG=/etc/router-bin/fstab.usb-overlay
OPAQUE=/etc/router-bin/opaque.list
BINROOT=/mnt/data/router-backup/bin
LOG=/root/boot-logs/router-bin-postflash.log
SDA2_LOG=/mnt/data/router-backup/bin/postflash.log
STATUS=/var/run/router-bin-postflash.status
LOCK=/var/run/router-bin-postflash.lock

mkdir -p /root/boot-logs 2>/dev/null

log() {
	printf '[%s] %s\n' "$(date '+%F %T')" "$*" >> "$LOG" 2>/dev/null
	[ -d /mnt/data ] && printf '[%s] %s\n' "$(date '+%F %T')" "$*" >> "$SDA2_LOG" 2>/dev/null
	logger -t router-bin-postflash "$*" 2>/dev/null
}
status() {
	printf '%s\n' "$1" > "$STATUS.tmp.$$" 2>/dev/null && mv "$STATUS.tmp.$$" "$STATUS" 2>/dev/null
}
fail() { log "FAIL: $*"; status "{\"state\":\"failed\",\"error\":\"$*\"}"; exit 1; }

# 单实例
exec 9>"$LOCK" 2>/dev/null
flock -n 9 2>/dev/null || exit 0

[ -f "$MARK" ] || exit 0
[ -f "$META" ] || fail "manifest 缺失"

ID=$(jq -r '.id // empty' "$META" 2>/dev/null)
PAYLOAD_NAME=$(jq -r '.payload // "payload.tar.gz"' "$META" 2>/dev/null)
[ -n "$ID" ] || fail "manifest 中 id 为空"
DIR="$BINROOT/$ID"
PAYLOAD="$DIR/$PAYLOAD_NAME"
[ -f "$PAYLOAD" ] || PAYLOAD="$DIR/payload.tar"
[ -f "$PAYLOAD" ] || PAYLOAD="$DIR/payload.tar.gz"

status '{"state":"running","step":"wait-usb"}'
log "开始首启恢复 id=$ID"

# 等 sda2 挂载（最多 30 秒），失败则手动挂
i=0
while [ $i -lt 30 ]; do
	grep -q ' /mnt/data ' /proc/mounts 2>/dev/null && break
	[ -b /dev/sda2 ] && mount /dev/sda2 /mnt/data 2>/dev/null && break
	i=$((i + 1))
	sleep 1
done
if ! grep -q ' /mnt/data ' /proc/mounts 2>/dev/null; then
	fail "sda2 未挂载，无法恢复"
fi
mkdir -p "$BINROOT" 2>/dev/null

# 挂 sda1（overlay 分区），失败则留在 NAND
status '{"state":"running","step":"mount-sda1"}'
mkdir -p /mnt/sda1 2>/dev/null
if ! grep -q ' /mnt/sda1 ' /proc/mounts 2>/dev/null; then
	mount /dev/sda1 /mnt/sda1 2>/dev/null || fail "sda1 挂载失败"
fi

switch_to_usb() {
	# 把 NAND fstab 切回“sda1 作为 /overlay”
	[ -f "$FSTAB_ORIG" ] || fail "缺少 $FSTAB_ORIG"
	cp -f "$FSTAB_ORIG" /etc/config/fstab || fail "写回 fstab 失败"
	uci commit fstab 2>/dev/null
	umount /mnt/sda1 2>/dev/null
	sync
	rm -f "$MARK"
	status '{"state":"done","step":"switched","reboot":true}'
	log "已切回 sda1 overlay，2 秒后重启"
	sleep 2
	# 不经过 /sbin/reboot 的 DSH 闸门，走 procd
	ubus call system reboot >/dev/null 2>&1 || /bin/busybox reboot -f 2>/dev/null
	exit 0
}

# 1) 已有有效 USB overlay：直接切回，保留刷入前全部状态
if [ -f /mnt/sda1/upper/etc/config/network ] && [ -f /mnt/sda1/upper/etc/config/fstab ]; then
	log "检测到 sda1 已有有效 overlay，直接切回（不覆盖）"
	switch_to_usb
fi

# 2) sda1 为空/重置：从 sda2 payload 恢复
[ -f "$PAYLOAD" ] || {
	log "sda1 无有效 overlay，且无 payload；保持 NAND 配置模式（保留标记，下次有 payload 可重试）"
	status '{"state":"done","step":"nand-only","reboot":false}'
	exit 0
}

status '{"state":"running","step":"verify-payload"}'
log "校验 payload: $PAYLOAD"
if [ -f "$PAYLOAD.sha256" ]; then
	( cd "$DIR" && sha256sum -c "$(basename "$PAYLOAD").sha256" ) >> "$LOG" 2>&1 || fail "payload sha256 校验失败"
else
	log "WARN: 缺少 payload.sha256，跳过哈希校验"
fi

FREE_MB=$(df -Pm /mnt/sda1 2>/dev/null | awk 'NR==2{print $4}')
[ -n "$FREE_MB" ] || FREE_MB=0
if [ "$FREE_MB" -lt 4096 ]; then
	fail "sda1 剩余 ${FREE_MB}MB，至少需要 4096MB 解压 payload"
fi

status '{"state":"running","step":"extract-payload"}'
NEW=/mnt/sda1/upper.new
rm -rf "$NEW" 2>/dev/null
mkdir -p "$NEW" || fail "无法创建 $NEW"
log "解压 payload 到 $NEW（约需数分钟）..."
tar -C "$NEW" -xpf "$PAYLOAD" >> "$LOG" 2>&1 || {
	rm -rf "$NEW" 2>/dev/null
	fail "payload 解压失败"
}

# 恢复 opaque 目录 xattr（tar 不支持 xattr，单独保存/应用）
if [ -s "$OPAQUE" ]; then
	status '{"state":"running","step":"apply-xattr"}'
	while IFS="$(printf '\t')" read -r rel val; do
		[ -n "$rel" ] || continue
		rel=${rel#rom/overlay/upper/}
		rel=${rel#/rom/overlay/upper/}
		[ -e "$NEW/$rel" ] || continue
		setfattr -n trusted.overlay.opaque -v "$val" "$NEW/$rel" 2>/dev/null
	done < "$OPAQUE"
fi

# 关键文件校验，缺一不替换
for p in \
	etc/config/network \
	etc/config/fstab \
	etc/config/mwan3 \
	etc/config/cloudflared \
	www/luci-static/resources/view/router_backup/overview.js \
	usr/libexec/rpcd/luci.router_backup \
	etc/init.d/router-restore \
	opt/open-box/bin/openbox-panel \
	mnt/apps/dsh/run-web.sh; do
	[ -e "$NEW/$p" ] || fail "payload 缺少关键文件: $p"
done
[ -d "$NEW/etc/cloudflared" ] || fail "payload 缺少 /etc/cloudflared"

# 用 .bin 自带的（较新）功能文件覆盖 payload 同名文件，避免 payload 与页面/后端版本不一致
for f in \
	usr/sbin/router-bin-backup.sh usr/sbin/router-bin-flash.sh usr/sbin/router-bin-verify.sh \
	usr/sbin/router-bin-postflash.sh usr/sbin/router-bin-job.sh \
	usr/libexec/rpcd/luci.router_backup \
	usr/share/rpcd/acl.d/luci-app-router-backup.json \
	usr/share/luci/menu.d/luci-app-router-backup.json \
	www/luci-static/resources/view/router_backup/overview.js \
	etc/init.d/router-bin-postflash; do
	[ -f "/$f" ] || continue
	mkdir -p "$(dirname "$NEW/$f")" 2>/dev/null
	cp -f "/$f" "$NEW/$f" 2>/dev/null || continue
	case "$f" in
		*.sh|usr/libexec/rpcd/*|etc/init.d/*) chmod 755 "$NEW/$f" 2>/dev/null ;;
		*) chmod 644 "$NEW/$f" 2>/dev/null ;;
	esac
done
mkdir -p "$NEW/etc/rc.d" 2>/dev/null
ln -sf ../init.d/router-bin-postflash "$NEW/etc/rc.d/S02router-bin-postflash"

status '{"state":"running","step":"swap-upper"}'
STAMP=$(date +%Y%m%d-%H%M%S)
if [ -d /mnt/sda1/upper ]; then
	mv /mnt/sda1/upper "/mnt/sda1/upper.old-$STAMP" || fail "备份旧 upper 失败"
fi
mv "$NEW" /mnt/sda1/upper || fail "替换 upper 失败"
sync

# 3) 切回 sda1 overlay 并重启
umount /mnt/sda1 2>/dev/null
switch_to_usb

exit 0
