#!/bin/sh
# =============================================================================
# 恢复后自动健康核验（S99，仅当 /var/run/router-restore.pending 存在）
# 结果：/root/boot-logs/RESTORE-VERIFY.md 和 <备份目录>/RESTORE-VERIFY.md
# =============================================================================
PENDING=/var/run/router-restore.pending
REPORT=/root/boot-logs/RESTORE-VERIFY.md
[ -s "$PENDING" ] || exit 0
DIR=$(sed -n '1p' "$PENDING" 2>/dev/null)
RESTORE_MODE=$(sed -n 's/^mode=//p' "$PENDING" 2>/dev/null | tail -1)
[ -n "$RESTORE_MODE" ] || RESTORE_MODE=unknown
[ -d "$DIR" ] || DIR=""
mkdir -p /root/boot-logs 2>/dev/null

RESULT=PASS
FAILED=""
WARN=""
fail() { RESULT=FAIL; FAILED="$FAILED
- $*"; }
warn() { WARN="$WARN
- $*"; }

# 等编排器面板就绪（最多 10 分钟）
i=0
while [ ! -f /var/run/boot-orchestrator/panels-done ] && [ "$i" -lt 120 ]; do
	sleep 5
	i=$((i + 1))
done

echo "== 恢复后健康核验 =="
echo "备份: ${DIR:-unknown}"

# 1 关键文件
for f in /etc/config/network /etc/config/firewall /etc/init.d/istore \
         /usr/sbin/router-restore.sh /usr/sbin/router-restore-preflight.sh \
         /usr/sbin/router-restore-verify.sh /etc/init.d/router-restore-verify \
         /usr/sbin/router-backup.sh /etc/init.d/router-restore \
         /usr/libexec/rpcd/luci.router_backup \
         /www/luci-static/resources/view/router_backup/overview.js; do
	[ -e "$f" ] || fail "缺少 $f"
done
grep -q '^start()' /etc/init.d/istore 2>/dev/null || fail "istore init 缺少 start()"

# 2 包数量
if [ -n "$DIR" ] && [ -f "$DIR/metadata/opkg-installed.txt" ]; then
	exp=$(wc -l < "$DIR/metadata/opkg-installed.txt")
	cur=$(opkg list-installed 2>/dev/null | wc -l)
	echo "包数量: 备份 $exp / 当前 $cur"
	[ "$cur" -ge $((exp - 5)) ] || fail "包数量明显减少（备份 $exp，当前 $cur）"
fi

# 3 iStore 元数据/缓存
if [ ! -d /tmp/run/istore-meta/meta ] || [ "$(find /tmp/run/istore-meta/meta -maxdepth 1 -type f 2>/dev/null | wc -l)" -lt 10 ]; then
	echo "重建 iStore 元数据..."
	/bin/is-opkg link_meta >/dev/null 2>&1
fi
meta_n=$(find /tmp/run/istore-meta/meta -maxdepth 1 -type f 2>/dev/null | wc -l)
echo "iStore 元数据: $meta_n"
[ "$meta_n" -ge 10 ] || fail "iStore 元数据为空"

# 4 核心服务/端口
for p in 22 53 80 3210 3036 7853 7891; do
	netstat -tln 2>/dev/null | grep -q ":$p " || fail "端口 $p 未监听"
done
for s in mwan3 cloudflared dsh-web openbox openbox-panel cron boot-watchdog rpcd; do
	ubus call service list "{\"name\":\"$s\"}" 2>/dev/null | grep -q '"running": *true' || \
		fail "服务 $s 未运行"
done

# 5 网络
ssid=$(iw dev 2>/dev/null | grep -c 'ssid')
echo "WiFi SSID: $ssid"
[ "$ssid" -ge 1 ] || fail "WiFi 无 SSID"
w10=$(ip -4 -o addr show pppoe-Wan10010 2>/dev/null | grep -c 'inet ')
w86=$(ip -4 -o addr show pppoe-Wan10086 2>/dev/null | grep -c 'inet ')
echo "Wan10010=$w10 Wan10086=$w86"
[ "$w10" -ge 1 ] || warn "Wan10010 未上线"
[ "$w86" -ge 1 ] || warn "Wan10086 未上线"

# 6 Docker / mnt/data
if [ -d /mnt/data ]; then
	if command -v docker >/dev/null 2>&1 && pidof dockerd >/dev/null 2>&1; then
		run=$(docker ps -q 2>/dev/null | wc -l)
		echo "Docker 运行容器: $run"
		[ "$run" -ge 1 ] || warn "Docker 无运行容器"
	else
		warn "dockerd 未运行"
	fi
else
	fail "/mnt/data 不存在"
fi

{
	echo "# 恢复后健康核验"
	echo
	echo "- 时间：$(date '+%F %T')"
	echo "- 备份：\`${DIR:-unknown}\`"
	echo "- 恢复模式：$RESTORE_MODE"
	echo "- 结果：**$RESULT**"
	echo
	echo "## 失败项"
	echo "${FAILED:-无}"
	echo
	echo "## 警告"
	echo "${WARN:-无}"
} > "$REPORT"
[ -n "$DIR" ] && cp -f "$REPORT" "$DIR/RESTORE-VERIFY.md" 2>/dev/null
rm -f "$PENDING"

echo "结果: $RESULT"
[ -n "$WARN" ] && echo "警告: $WARN"
[ -n "$FAILED" ] && echo "失败: $FAILED"
exit 0
