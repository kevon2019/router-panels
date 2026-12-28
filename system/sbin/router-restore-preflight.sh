#!/bin/sh
# =============================================================================
# 一键恢复前置验证：任何 restore 之前自动执行
#   router-restore-preflight.sh <备份目录> [--full|--system|--config-only]
#
# 模式：
#   --full          完整恢复（overlay + config + /mnt/data，必须含 data.tar.gz）
#   --system        系统恢复（overlay + config，保留 /mnt/data）
#   --config-only   仅配置恢复（只检查 config.tar.gz）
#
# 检查：
#   1 MANIFEST SHA256
#   2 overlay/config/data gzip 完整性
#   3 overlay/config tar 关键文件（mwan3/cloudflared/istore/网络/防火墙/opkg/恢复服务/LuCI app）
#   4 固件版本匹配（openwrt_release）
#   5 恢复空间（overlay upper + staging + 数据）
#   6 iStore 修复（etc/init.d/istore 必须有 start()）
#   7 数据分区（完整恢复必须含 Docker/OpenBox 数据；系统/配置模式保留现数据）
#   8 包数量（备份 metadata vs 当前）
#
# 结果写入：
#   /root/boot-logs/RESTORE-PREFLIGHT.md
#   <备份目录>/RESTORE-PREFLIGHT.md
# 失败返回 1；restore 脚本默认中止。
# =============================================================================
DIR="$1"
MODE=full
case "$2" in
	--config-only) MODE=config ;;
	--system) MODE=system ;;
	--full) MODE=full ;;
esac
CONFIG_ONLY=0
[ "$MODE" = "config" ] && CONFIG_ONLY=1
REPORT=/root/boot-logs/RESTORE-PREFLIGHT.md
mkdir -p /root/boot-logs 2>/dev/null

RESULT=PASS
FAILED=""
WARN=""
fail() { RESULT=FAIL; FAILED="$FAILED
- $*"; }
warn() { WARN="$WARN
- $*"; }
logline() { printf '%s\n' "$*" >> "$REPORT"; }

[ -n "$DIR" ] && [ -d "$DIR" ] || { echo "备份目录不存在"; exit 1; }
ARCHIVE="$DIR/overlay-upper.tar.gz"
CONF="$DIR/config.tar.gz"
MAN="$DIR/MANIFEST.sha256"
[ "$CONFIG_ONLY" = "1" ] && ARCHIVE="$CONF"

echo "== iStore 恢复前置验证 =="
echo "备份: $DIR"

if [ -f "$MAN" ]; then
	echo "1) MANIFEST SHA256 ..."
	if ! (cd "$DIR" && sha256sum -c MANIFEST.sha256 >/dev/null 2>&1); then
		fail "MANIFEST SHA256 校验失败"
	else
		echo "   OK"
	fi
else
	fail "缺少 MANIFEST.sha256"
fi

echo "2) gzip 完整性 ..."
for f in "$DIR/overlay-upper.tar.gz" "$DIR/config.tar.gz" "$DIR/data.tar.gz"; do
	[ -f "$f" ] || continue
	if ! gzip -t "$f" >/dev/null 2>&1; then
		fail "gzip 损坏: $(basename "$f")"
	else
		echo "   OK: $(basename "$f")"
	fi
done

echo "3) 关键文件 ..."
if [ "$CONFIG_ONLY" = "1" ]; then
	LIST=$(mktemp /tmp/preflight.XXXXXX)
	tar -tzf "$CONF" > "$LIST" 2>/dev/null
	for p in etc/config/network etc/config/firewall etc/config/mwan3 etc/config/cloudflared etc/config/istore \
	         etc/init.d/istore etc/init.d/router-restore etc/init.d/router-restore-verify \
	         usr/sbin/router-restore-postcheck.sh etc/config/fstab; do
		grep -qxF "$p" "$LIST" || fail "config 缺少 $p"
	done
	rm -f "$LIST"
else
	[ -f "$ARCHIVE" ] || fail "缺少 overlay-upper.tar.gz"
	LIST=$(mktemp /tmp/preflight.XXXXXX)
	tar -tzf "$ARCHIVE" > "$LIST" 2>/dev/null
	for p in ./etc/config/network ./etc/config/firewall \
	         ./etc/config/mwan3 ./etc/config/cloudflared ./etc/config/istore \
	         ./usr/lib/opkg/status \
	         ./etc/init.d/istore ./etc/init.d/router-restore \
	         ./usr/sbin/router-restore.sh ./usr/sbin/router-restore-preflight.sh \
	         ./usr/sbin/router-restore-verify.sh ./usr/sbin/router-restore-postcheck.sh ./etc/init.d/router-restore-verify \
	         ./usr/libexec/rpcd/luci.router_backup \
	         ./www/luci-static/resources/view/router_backup/overview.js \
	         ./usr/share/luci/menu.d/luci-app-router-backup.json; do
		grep -qxF "$p" "$LIST" || fail "overlay 缺少 $p"
	done
	rm -f "$LIST"
fi

echo "4) iStore 修复 ..."
if [ "$CONFIG_ONLY" = "1" ]; then
	tar -xOzf "$CONF" etc/init.d/istore 2>/dev/null | grep -q '^start()' || \
		fail "备份的 istore init 没有 start()（恢复后 iStore 会空）"
else
	tar -xOzf "$ARCHIVE" ./etc/init.d/istore 2>/dev/null | grep -q '^start()' || \
		fail "备份的 istore init 没有 start()（恢复后 iStore 会空）"
fi

echo "5) 固件兼容 ..."
if [ -f "$DIR/metadata/openwrt_release" ] && [ -f /etc/openwrt_release ]; then
	br=$(grep -E '^DISTRIB_RELEASE=' "$DIR/metadata/openwrt_release" | cut -d"'" -f2)
	cr=$(grep -E '^DISTRIB_RELEASE=' /etc/openwrt_release | cut -d"'" -f2)
	bt=$(grep -E '^DISTRIB_TARGET=' "$DIR/metadata/openwrt_release" | cut -d"'" -f2)
	ct=$(grep -E '^DISTRIB_TARGET=' /etc/openwrt_release | cut -d"'" -f2)
	ba=$(grep -E '^DISTRIB_ARCH=' "$DIR/metadata/openwrt_release" | cut -d"'" -f2)
	ca=$(grep -E '^DISTRIB_ARCH=' /etc/openwrt_release | cut -d"'" -f2)
	if [ "$br" != "$cr" ] || [ "$bt" != "$ct" ] || [ "$ba" != "$ca" ]; then
		fail "固件版本不匹配：备份 $br/$bt/$ba，当前 $cr/$ct/$ca"
	fi
else
	warn "缺少固件版本元数据，未做兼容性校验"
fi

echo "6) 恢复空间 ..."
if [ "$CONFIG_ONLY" = "1" ]; then
	need=2000
else
	need=4500
fi
free_upper=$(df -Pm /rom/overlay/upper 2>/dev/null | awk 'NR==2{print $4}')
free_stage=$(df -Pm "$(dirname "$DIR")" 2>/dev/null | awk 'NR==2{print $4}')
[ -n "$free_upper" ] || free_upper=0
[ -n "$free_stage" ] || free_stage=0
[ "$free_upper" -ge "$need" ] || fail "overlay 分区剩余 ${free_upper}MB < ${need}MB"
[ "$free_stage" -ge "$need" ] || fail "备份分区剩余 ${free_stage}MB < ${need}MB"

echo "7) 数据分区 ..."
if [ "$MODE" = "full" ]; then
	[ -f "$DIR/data.tar.gz" ] || fail "完整恢复缺少 data.tar.gz（Docker/OpenBox 数据不在包内）"
	if [ -f "$DIR/data.tar.gz" ]; then
		DLIST=$(mktemp /tmp/preflight-data.XXXXXX)
		tar -tzf "$DIR/data.tar.gz" > "$DLIST" 2>/dev/null
		for p in ./opt/open-box ./opt/open-box/etc/config.json ./opt/open-box/bin/openbox-panel ./docker; do
			grep -q "^$p" "$DLIST" || fail "data 缺少 $p"
		done
		rm -f "$DLIST"
		dmb=$(du -sm /mnt/data 2>/dev/null | awk '{print $1}')
		[ -n "$dmb" ] || dmb=0
		fd=$(df -Pm /mnt/data 2>/dev/null | awk 'NR==2{print $4}')
		[ -n "$fd" ] || fd=0
		[ "$fd" -ge $((dmb + 3000)) ] || fail "/mnt/data 剩余 ${fd}MB，完整恢复（含回滚快照）至少需要 $((dmb + 3000))MB"
		echo "   包含 data.tar.gz（Docker/OpenBox），当前 /mnt/data ${dmb}MB"
	fi
elif [ "$MODE" = "system" ]; then
	[ -d /mnt/data ] || fail "系统恢复要求现有 /mnt/data 存在"
	if [ -f "$DIR/data.tar.gz" ]; then
		echo "   备份含 data.tar.gz；系统恢复将保留现有 /mnt/data"
	else
		warn "备份无 data.tar.gz；系统恢复保留现有 /mnt/data"
	fi
else
	echo "   仅配置恢复：不动 /mnt/data"
	[ -d /mnt/data ] || warn "/mnt/data 不存在（仅配置恢复不影响它）"
fi

echo "8) 包数量 ..."
if [ -f "$DIR/metadata/opkg-installed.txt" ]; then
	exp=$(wc -l < "$DIR/metadata/opkg-installed.txt")
	cur=$(opkg list-installed 2>/dev/null | wc -l)
	echo "   备份 $exp 个包，当前 $cur 个"
else
	warn "缺少 metadata/opkg-installed.txt"
fi

{
	echo "# 一键恢复前置验证"
	echo
	echo "- 备份目录：\`$DIR\`"
	echo "- 时间：$(date '+%F %T')"
	echo "- 模式：$MODE"
	echo "- 结果：**$RESULT**"
	echo
	echo "## 失败项"
	echo "${FAILED:-无}"
	echo
	echo "## 警告"
	echo "${WARN:-无}"
} > "$REPORT"
cp -f "$REPORT" "$DIR/RESTORE-PREFLIGHT.md" 2>/dev/null

echo
echo "结果: $RESULT"
[ -n "$WARN" ] && echo "警告: $WARN"
[ -n "$FAILED" ] && echo "失败: $FAILED"
[ "$RESULT" = "PASS" ] || exit 1
exit 0
