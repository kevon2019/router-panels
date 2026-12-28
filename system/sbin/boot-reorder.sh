#!/bin/sh
# =============================================================================
# /usr/sbin/boot-reorder.sh — 开机启动项重排工具
#
#   plan     只预览：哪些服务保留、哪些停用、defer.list 顺序（不修改系统）
#   apply    按 core.list 保留核心服务，其余从 /etc/rc.d 移除并生成 defer.list
#   status   显示当前核心 / 手动 / 延后 / 已启用清单与编排器状态
#   restore  按 original-enabled.list 恢复改动前的全部自启动
#
# 说明：本工具用“精确删除 /etc/rc.d 里的 S* 链接”而不是 init.d disable，
# 因为 rc.common 的 disable 只匹配两位 START 数字，S100 这种会漏删；
# 且服务名可能以数字开头（01_skb_recycler / 3proxy / 5g-nosuspend）。
# =============================================================================
CFG=/etc/boot-orchestrator
CORE=$CFG/core.list
PRIO=$CFG/defer-priority.list
MANUAL=$CFG/manual.list
DROP=$CFG/drop.list
DEFER=$CFG/defer.list
ORIG=$CFG/original-enabled.list

svc_name() {
	if [ -L "$1" ]; then
		basename "$(readlink "$1")" 2>/dev/null
	else
		basename "$1" 2>/dev/null | sed 's/^S[0-9][0-9]*//'
	fi
}
in_list() { [ -f "$2" ] && grep -qxF "$1" "$2" 2>/dev/null; }
# 列表每行可能是“服务名 间隔 超时”，按第一个字段匹配
in_first() { [ -f "$2" ] && grep -qE "^[[:space:]]*$1([[:space:]]|$)" "$2" 2>/dev/null; }
enabled_links() { ls /etc/rc.d/S* 2>/dev/null; }

# 生成 defer 列表到 $1
build_defer() {
	local out="$1" tmp raw n g t l
	tmp=$(mktemp /tmp/bootreorder.XXXXXX)
	raw=$(mktemp /tmp/bootreorder.XXXXXX)
	# 来源 = 首次 apply 记录的原自启动清单 ∪ 当前仍启用的链接。
	# 这样重复 apply 不会因为链接已删除而把 defer.list 清空。
	{
		[ -f "$ORIG" ] && cat "$ORIG"
		for l in $(enabled_links); do svc_name "$l"; done
	} | sort -u > "$raw"
	while read -r n; do
		[ -n "$n" ] || continue
		in_list "$n" "$CORE" && continue
		in_list "$n" "$MANUAL" && continue
		in_list "$n" "$DROP" && continue
		echo "$n" >> "$tmp"
	done < "$raw"
	sort -u "$tmp" > "$tmp.sorted" && mv "$tmp.sorted" "$tmp"
	rm -f "$raw"
	: > "$out"
	while read -r n g t; do
		case "$n" in ''|\#*) continue ;; esac
		grep -qxF "$n" "$tmp" || continue
		in_first "$n" "$out" || echo "$n ${g:-8} ${t:-60}" >> "$out"
	done < "$PRIO"
	while read -r n; do
		[ -n "$n" ] || continue
		in_first "$n" "$PRIO" && continue
		in_first "$n" "$out" || echo "$n 8 60" >> "$out"
	done < "$tmp"
	rm -f "$tmp"
}

plan() {
	local l n out=/tmp/boot-defer.plan
	build_defer "$out"
	echo "=== 保留在 rc.d（核心）==="
	for l in $(enabled_links); do
		n=$(svc_name "$l")
		in_list "$n" "$CORE" && echo "  KEEP    $n"
	done
	echo
	echo "=== 由编排器手动启动 ==="
	for l in $(enabled_links); do
		n=$(svc_name "$l")
		in_list "$n" "$MANUAL" && echo "  MANUAL  $n"
	done
	echo
	echo "=== 直接停用（不再启动）==="
	for l in $(enabled_links); do
		n=$(svc_name "$l")
		in_list "$n" "$DROP" && echo "  DROP    $n"
	done
	echo
	echo "=== 移出 rc.d 并延后逐个启动（顺序）==="
	awk '{printf "  %3d  %s\n", NR, $0}' "$out"
	echo
	echo "统计：核心 $(grep -cve '^#' -e '^$' "$CORE") / 手动 $(grep -cve '^#' -e '^$' "$MANUAL") / 延后 $(grep -cve '^#' -e '^$' "$out") / 停用 $(grep -cve '^#' -e '^$' "$DROP")"
}

apply() {
	[ -f "$CORE" ] || { echo "缺少 $CORE"; exit 1; }
	[ -f "$PRIO" ] || { echo "缺少 $PRIO"; exit 1; }
	[ -f "$MANUAL" ] || { echo "缺少 $MANUAL"; exit 1; }
	[ -f "$DROP" ] || { echo "缺少 $DROP"; exit 1; }

	if [ ! -f "$ORIG" ]; then
		for l in $(enabled_links); do svc_name "$l"; done | sort -u > "$ORIG"
	fi

	build_defer "$DEFER"

	for l in $(enabled_links); do
		n=$(svc_name "$l")
		in_list "$n" "$CORE" && continue
		rm -f "$l"
		echo "disabled: $n  ($l)"
	done

	if [ -x /etc/init.d/boot-orchestrator ]; then
		/etc/init.d/boot-orchestrator enable >/dev/null 2>&1
	fi
	echo "----"
	echo "核心服务: $(grep -cve '^#' -e '^$' "$CORE") 个"
	echo "延后服务: $(grep -cve '^#' -e '^$' "$DEFER") 个 -> $DEFER"
	echo "手动服务: $(grep -cve '^#' -e '^$' "$MANUAL") 个（由编排器按阶段启动）"
}

status() {
	echo "=== core.list ==="; sed 's/^/  /' "$CORE" 2>/dev/null
	echo "=== manual.list ==="; sed 's/^/  /' "$MANUAL" 2>/dev/null
	echo "=== drop.list ==="; sed 's/^/  /' "$DROP" 2>/dev/null
	echo "=== defer.list（按启动顺序）==="; awk '{printf "  %3d  %s\n", NR, $0}' "$DEFER" 2>/dev/null
	echo "=== 当前 /etc/rc.d 自启动 ==="
	for l in $(enabled_links); do echo "  $(svc_name "$l")"; done
	echo "=== 编排器状态 ==="
	if ubus call service list '{"name":"boot-orchestrator"}' 2>/dev/null | grep -q '"running": *true'; then
		echo "  boot-orchestrator: running"
	else
		echo "  boot-orchestrator: stopped"
	fi
	for f in core-ready done panels-done defer-done watchdog-on; do
		[ -f "/var/run/boot-orchestrator/$f" ] && echo "  $f: yes" || echo "  $f: no"
	done
}

restore() {
	[ -f "$ORIG" ] || { echo "缺少 $ORIG，无法恢复"; exit 1; }
	while read -r n; do
		[ -n "$n" ] || continue
		if [ -x "/etc/init.d/$n" ]; then
			/etc/init.d/"$n" enable >/dev/null 2>&1 && echo "enabled: $n"
		fi
	done < "$ORIG"
	echo "已按 $ORIG 恢复全部原自启动项"
}

case "$1" in
	plan) plan ;;
	apply) apply ;;
	status) status ;;
	restore) restore ;;
	*)
		echo "用法: $0 {plan|apply|status|restore}"
		exit 1
		;;
esac
