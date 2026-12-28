#!/bin/sh
# =============================================================================
# 恢复后、重启前的可用性自检
#   router-restore-postcheck.sh <full|system|config>
#
# 目标：在重启前发现恢复出来的 overlay/配置/脚本/面板/数据是否可用，
#       避免重启后直接崩。失败时 restore 脚本会回滚并拒绝重启。
#
# 检查的是恢复后 live /（overlay 已被覆盖，重启后用的就是它）。
# =============================================================================
MODE="$1"
REPORT=/root/boot-logs/RESTORE-POSTCHECK.md
FAIL=0
FAILED=""
WARN=""
mkdir -p /root/boot-logs 2>/dev/null

fail() { FAIL=1; FAILED="$FAILED
- $*"; }
warn() { WARN="$WARN
- $*"; }
need() { [ -e "$1" ] || fail "缺少 $1"; }
needx() { [ -x "$1" ] || fail "缺少可执行 $1"; }

echo "== 恢复后、重启前自检（$MODE） =="

# 1 基础启动链
need /sbin/init
need /bin/sh
need /etc/inittab
need /etc/rc.local
need /etc/fstab
need /etc/passwd
need /etc/shadow
need /etc/config/network
need /etc/config/firewall
need /usr/lib/opkg/status
need /usr/sbin/uhttpd
command -v rpcd >/dev/null 2>&1 || fail "rpcd 不存在"

# 2 恢复/备份/核验工具与 LuCI app
needx /usr/sbin/router-backup.sh
needx /usr/sbin/router-restore.sh
needx /usr/sbin/router-restore-preflight.sh
needx /usr/sbin/router-restore-verify.sh
needx /etc/init.d/router-restore
needx /etc/init.d/router-restore-verify
need /etc/rc.d/S01router-restore
need /etc/rc.d/S99router-restore-verify
need /usr/libexec/rpcd/luci.router_backup
need /www/luci-static/resources/view/router_backup/overview.js
need /usr/share/luci/menu.d/luci-app-router-backup.json

# 3 init 脚本语法
for f in /etc/init.d/*; do
	[ -f "$f" ] || continue
	sh -n "$f" 2>/dev/null || fail "init 语法错误: $f"
done

# 4 关键 shell 脚本语法
for f in /usr/sbin/router-backup.sh /usr/sbin/router-backup-job.sh \
         /usr/sbin/router-restore.sh /usr/sbin/router-restore-preflight.sh \
         /usr/sbin/router-restore-verify.sh /usr/sbin/boot-orchestrator.sh \
         /usr/sbin/boot-watchdog.sh /usr/sbin/boot-failsafe.sh \
         /usr/sbin/dsh-net-guard.sh /usr/sbin/dsh-disruptive-guard.sh \
         /usr/libexec/rpcd/luci.router_backup; do
	[ -f "$f" ] || continue
	sh -n "$f" 2>/dev/null || fail "脚本语法错误: $f"
done

# 5 LuCI Lua 控制器语法（luac 可用时）
if command -v luac >/dev/null 2>&1; then
	for f in /usr/lib/lua/luci/controller/*.lua; do
		[ -f "$f" ] || continue
		luac -p "$f" 2>/dev/null || fail "Lua 语法错误: $f"
	done
fi

# 6 iStore 修复 + 元数据
grep -q '^start()' /etc/init.d/istore 2>/dev/null || fail "istore init 缺少 start()"
[ -x /bin/is-opkg ] || fail "缺少 /bin/is-opkg（iStore 无法重建元数据）"

# 7 功能配置
need /etc/config/mwan3
need /etc/config/cloudflared
need /etc/config/istore
[ -x /usr/bin/cloudflared ] || warn "缺少 /usr/bin/cloudflared"
[ -d /mnt/apps/dsh ] || fail "缺少 DSH 面板 /mnt/apps/dsh"
[ -L /opt ] && [ -d /mnt/data/opt ] || warn "/opt 或 /mnt/data/opt 不完整"

# 8 rc.d 关键链接
for l in S01router-restore S01boot-enforce S99router-restore-verify; do
	[ -e "/etc/rc.d/$l" ] || fail "缺少 /etc/rc.d/$l"
done

# 9 数据分区 / Docker / OpenBox
if [ -d /mnt/data ]; then
	[ -d /mnt/data/opt/open-box ] || fail "缺少 /mnt/data/opt/open-box"
	[ -d /mnt/data/lxc ] || warn "缺少 /mnt/data/lxc（Docker/LXC 数据）"
	[ -d /mnt/data/opt ] || fail "缺少 /mnt/data/opt"
else
	fail "/mnt/data 未挂载"
fi

# 10 配置可解析
if command -v uci >/dev/null 2>&1; then
	uci show network >/dev/null 2>&1 || fail "uci network 解析失败"
	uci show firewall >/dev/null 2>&1 || fail "uci firewall 解析失败"
	uci show mwan3 >/dev/null 2>&1 || warn "uci mwan3 解析失败"
	uci show cloudflared >/dev/null 2>&1 || warn "uci cloudflared 解析失败"
fi

# 11 opkg 数据库可读
if command -v opkg >/dev/null 2>&1; then
	opkg list-installed >/dev/null 2>&1 || fail "opkg 数据库不可读"
fi

{
	echo "# 恢复后、重启前自检"
	echo
	echo "- 时间：$(date '+%F %T')"
	echo "- 模式：$MODE"
	echo "- 结果：**$([ "$FAIL" = 0 ] && echo PASS || echo FAIL)**"
	echo
	echo "## 失败项"
	echo "${FAILED:-无}"
	echo
	echo "## 警告"
	echo "${WARN:-无}"
} > "$REPORT"

echo "结果: $([ "$FAIL" = 0 ] && echo PASS || echo FAIL)"
[ -n "$WARN" ] && echo "警告: $WARN"
[ -n "$FAILED" ] && echo "失败: $FAILED"
[ "$FAIL" = 0 ] || exit 1
exit 0
