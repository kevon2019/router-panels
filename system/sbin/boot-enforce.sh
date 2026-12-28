#!/bin/sh
# =============================================================================
# 开机 S* 链接强制收敛（S01，早于 S08/S10/S15）
# 只允许 core.list 里的服务留在 /etc/rc.d；其余 S* 链接删除，
# 防止 opkg postinst / 主题安装 / 厂商脚本把服务重新 enable，破坏最小启动。
# 被删除的服务仍由 boot-orchestrator 按 defer.list 延后启动。
# =============================================================================
CORE=/etc/boot-orchestrator/core.list
LOG=/root/boot-logs/rc-enforce.log
mkdir -p /root/boot-logs
[ -f "$CORE" ] || exit 0

for l in /etc/rc.d/S*; do
	[ -L "$l" ] || continue
	n=$(basename "$(readlink "$l")" 2>/dev/null)
	[ -n "$n" ] || continue
	grep -qxF "$n" "$CORE" 2>/dev/null && continue
	rm -f "$l"
	printf '[%s] removed %s (%s not in core.list)\n' "$(date '+%F %T')" "$l" "$n" >> "$LOG"
done
exit 0
