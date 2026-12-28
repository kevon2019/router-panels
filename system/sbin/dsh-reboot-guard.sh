#!/bin/sh
# =============================================================================
# DSH 重启/关机守护
#   /sbin/reboot、/sbin/poweroff、/sbin/halt 都指向本脚本。
#   - 非 DSH 调用（SSH/LuCI/procd）放行；
#   - DSH 会话调用必须先在最后一步执行：
#       /usr/sbin/dsh-preflight.sh reboot
#     生成 120 秒一次性 token，否则拦截并记日志。
#   自检（不会真的重启）：/sbin/reboot --check
# =============================================================================
ACTION=${0##*/}
case "$ACTION" in
	reboot|poweroff|halt) ;;
	*) ACTION=reboot ;;
esac
GUARD=/var/run/dsh-guard
LOG=/root/boot-logs/dangerous-ops.log
TOKEN="$GUARD/allow-reboot"
mkdir -p "$GUARD" /root/boot-logs 2>/dev/null

log() {
	printf '[%s] %s\n' "$(date '+%F %T')" "$*" >> "$LOG" 2>/dev/null
	logger -t dsh-reboot-guard "$*" 2>/dev/null
}

is_dsh() {
	[ "$DSH_SHELL" = "1" ] && return 0
	[ -n "$DSH_SESSION_ID" ] && return 0
	local p=$$ i=0 cmd
	while [ -n "$p" ] && [ "$p" != "1" ] && [ "$i" -lt 12 ]; do
		cmd=$(tr '\0' ' ' < "/proc/$p/cmdline" 2>/dev/null)
		case "$cmd" in
			*"@deepseek-ai/dsh"*|*"/mnt/apps/dsh/run-web.sh"*) return 0 ;;
		esac
		p=$(awk '/^PPid:/{print $2}' "/proc/$p/status" 2>/dev/null)
		i=$((i + 1))
	done
	return 1
}

check=0
for a in "$@"; do
	[ "$a" = "--check" ] && check=1
done

if is_dsh; then
	if [ "$check" = "1" ]; then
		/usr/sbin/dsh-disruptive-guard.sh verify reboot
		exit $?
	fi

	if /usr/sbin/dsh-disruptive-guard.sh consume reboot; then
		log "ALLOW $ACTION by DSH (final-step consumed): $*"
		exec /bin/busybox "$ACTION" "$@"
	fi

	log "BLOCK $ACTION by DSH (no valid final-step token): caller=$(tr '\0' ' ' < "/proc/$PPID/cmdline" 2>/dev/null | cut -c1-200)"
	echo "DSH 守护：已拦截来自 DSH 会话的 $ACTION。"
	echo "路由器没有重启。若确需重启："
	echo "  1) /usr/sbin/dsh-preflight.sh reboot --final"
	echo "  2) 把 /sbin/reboot 放到任务最后一步执行（token 120 秒有效）"
	exit 1
fi

# 非 DSH 调用（SSH / LuCI / procd / 计划任务）直接放行
log "ALLOW $ACTION by non-DSH caller: $(tr '\0' ' ' < "/proc/$PPID/cmdline" 2>/dev/null | cut -c1-160)"
exec /bin/busybox "$ACTION" "$@"
