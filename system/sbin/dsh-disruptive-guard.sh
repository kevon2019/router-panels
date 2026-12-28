#!/bin/sh
# =============================================================================
# DSH 最终一步守护（disruptive final-step guard）
#
# 目标：重启 / 关 WiFi / 断开任意 WAN 这类操作，必须是 DSH 调试任务的最后一步。
#
# 授权流程（强制）：
#   /usr/sbin/dsh-preflight.sh netdown --final
#   /usr/sbin/dsh-preflight.sh reboot  --final
# 或直接：
#   /usr/sbin/dsh-disruptive-guard.sh arm netdown --final
#   /usr/sbin/dsh-disruptive-guard.sh arm reboot  --final
#
# 产物：
#   /var/run/dsh-guard/allow-reboot | allow-netdown   （120 秒一次性 expiry）
#   /var/run/dsh-guard/final-step                     （action/expiry/nonce）
# 实际动作前：
#   - reboot 守护 / ifdown / wifi down / mwan3 stop 会调用 verify/consume；
#   - token 过期或没有 final-step 一律拦截；
#   - consume 后 token 和 final-step 都删除，不能重复使用。
#
# 子命令：
#   arm <reboot|netdown> --final
#   verify <reboot|netdown>
#   consume <reboot|netdown>
#   status
#   daemon        # procd 常驻：过期清理 + 审计
# =============================================================================
GUARD=/var/run/dsh-guard
LOG=/root/boot-logs/disruptive.log
DANGER=/root/boot-logs/dangerous-ops.log
FINAL="$GUARD/final-step"
mkdir -p "$GUARD" /root/boot-logs 2>/dev/null
chmod 700 "$GUARD" 2>/dev/null

log() {
	printf '[%s] %s\n' "$(date '+%F %T')" "$*" >> "$LOG" 2>/dev/null
	printf '[%s] %s\n' "$(date '+%F %T')" "$*" >> "$DANGER" 2>/dev/null
	logger -t dsh-disruptive "$*" 2>/dev/null
}

heavy_jobs() {
	local p pid cmd
	for p in /proc/[0-9]*; do
		[ -r "$p/cmdline" ] || continue
		pid=${p#/proc/}
		cmd=$(tr '\0' ' ' < "$p/cmdline" 2>/dev/null)
		case "$cmd" in
			"bash -c "*|"sh -c "*) continue ;;
			*"dsh-preflight.sh"*|*"dsh-disruptive-guard.sh"*|*"dsh-reboot-guard.sh"*) continue ;;
			*"grep"*|*"pgrep"*) continue ;;
		esac
		case "$cmd" in
			*"docker pull"*|*"docker run"*|*"docker create"*|*"opkg install"*|*"is-opkg install"*|*"install-batch.sh"*)
				echo "$pid $cmd"
				;;
		esac
	done | head -3
}

read_final() {
	[ -f "$FINAL" ] || return 1
	F_ACTION=$(sed -n 's/^action=//p' "$FINAL" 2>/dev/null | head -1)
	F_EXP=$(sed -n 's/^expiry=//p' "$FINAL" 2>/dev/null | head -1)
	F_NONCE=$(sed -n 's/^nonce=//p' "$FINAL" 2>/dev/null | head -1)
	[ -n "$F_ACTION" ] && [ -n "$F_EXP" ] && [ -n "$F_NONCE" ]
}

verify() {
	local action="$1" token exp now
	case "$action" in
		reboot|netdown) ;;
		*) echo "BLOCK: 未知动作 $action"; return 1 ;;
	esac
	token="$GUARD/allow-$action"
	now=$(date +%s)
	[ -s "$token" ] || { echo "BLOCK: 没有 $action 最终授权（allow-$action 不存在）"; return 1; }
	exp=$(cat "$token" 2>/dev/null | tr -dc '0-9')
	[ -n "$exp" ] || { echo "BLOCK: $action token 内容无效"; return 1; }
	[ "$now" -le "$exp" ] 2>/dev/null || { echo "BLOCK: $action token 已过期（expiry=$exp）"; return 1; }
	read_final || { echo "BLOCK: 缺少 final-step 标记（不是最后一步授权）"; return 1; }
	[ "$F_ACTION" = "$action" ] || { echo "BLOCK: final-step 动作不匹配（$F_ACTION != $action）"; return 1; }
	[ "$now" -le "$F_EXP" ] 2>/dev/null || { echo "BLOCK: final-step 已过期"; return 1; }
	echo "ALLOW: $action 最终授权有效（剩余 $((exp - now))s，nonce=$F_NONCE）"
	return 0
}

consume() {
	local action="$1" token
	verify "$action" || return 1
	token="$GUARD/allow-$action"
	rm -f "$token" "$FINAL"
	log "CONSUME FINAL $action (一次性授权已使用)"
	return 0
}

arm() {
	local action="$1" final="$2" now exp nonce t e jobs
	case "$action" in
		reboot|netdown) ;;
		*) echo "用法: $0 arm reboot|netdown --final"; return 2 ;;
	esac
	[ "$final" = "--final" ] || {
		echo "拒绝：必须显式加 --final，表示这是 DSH 任务的最后一步。"
		echo "  例：/usr/sbin/dsh-preflight.sh netdown --final"
		return 2
	}
	now=$(date +%s)
	for t in "$GUARD/allow-reboot" "$GUARD/allow-netdown"; do
		[ -s "$t" ] || continue
		e=$(cat "$t" 2>/dev/null | tr -dc '0-9')
		if [ -n "$e" ] && [ "$now" -le "$e" ] 2>/dev/null; then
			echo "拒绝：已有未执行的最终授权 $t（expiry=$e），先执行或等待过期。"
			return 1
		fi
	done
	if ! pgrep -f '[d]ropbear' >/dev/null 2>&1; then
		echo "拒绝：dropbear 未运行，断网/重启后可能失联。"
		return 1
	fi
	if ! ip -4 -o addr show br-lan 2>/dev/null | grep -q 'inet '; then
		echo "拒绝：br-lan 没有 IPv4，断网/重启后可能失联。"
		return 1
	fi
	jobs=$(heavy_jobs)
	if [ -n "$jobs" ]; then
		echo "拒绝：还有重任务在跑，先等它结束："
		echo "$jobs"
		return 1
	fi

	exp=$((now + 120))
	nonce="$now-$$"
	printf '%s\n' "$exp" > "$GUARD/allow-$action"
	{
		echo "action=$action"
		echo "expiry=$exp"
		echo "nonce=$nonce"
	} > "$FINAL"
	chmod 600 "$GUARD/allow-$action" "$FINAL" 2>/dev/null
	log "ARM FINAL $action expiry=$exp nonce=$nonce"
	echo "已授权最终动作：$action（120 秒，一次性）"
	echo "  token: $GUARD/allow-$action"
	echo "  final: $FINAL"
	echo "现在必须立刻执行该动作，并且之后不要再做任何路由器修改。"
	return 0
}

status() {
	echo "=== DSH disruptive guard status ==="
	for t in "$GUARD/allow-reboot" "$GUARD/allow-netdown"; do
		if [ -s "$t" ]; then
			e=$(cat "$t" | tr -dc '0-9')
			echo "$t expiry=$e now=$(date +%s)"
		else
			echo "$t (none)"
		fi
	done
	if read_final; then
		echo "final-step: action=$F_ACTION expiry=$F_EXP nonce=$F_NONCE"
	else
		echo "final-step: (none)"
	fi
}

daemon() {
	local now e action
	while :; do
		sleep 2
		now=$(date +%s)
		if [ -f "$FINAL" ]; then
			if read_final; then
				if [ "$now" -gt "$F_EXP" ] 2>/dev/null; then
					action="$F_ACTION"
					rm -f "$FINAL" "$GUARD/allow-$action"
					log "EXPIRE final-step $action（120 秒内未执行，已撤销）"
				fi
			else
				rm -f "$FINAL"
				log "CLEAN invalid final-step"
			fi
		fi
		for t in "$GUARD/allow-reboot" "$GUARD/allow-netdown"; do
			[ -s "$t" ] || continue
			e=$(cat "$t" 2>/dev/null | tr -dc '0-9')
			if [ -z "$e" ] || [ "$now" -gt "$e" ] 2>/dev/null; then
				rm -f "$t"
				log "EXPIRE token $t"
			fi
		done
	done
}

case "$1" in
	arm) arm "$2" "$3" ;;
	verify) verify "$2" ;;
	consume) consume "$2" ;;
	status) status ;;
	daemon) daemon ;;
	*) echo "用法: $0 {arm <reboot|netdown> --final|verify <reboot|netdown>|consume <reboot|netdown>|status|daemon}"; exit 2 ;;
esac
