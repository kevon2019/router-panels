#!/bin/sh
# 资源恢复后手动续跑被暂停的软件包队列（不重启路由器、不断网）
STATE=/var/run/boot-orchestrator
[ -f "$STATE/core-done" ] || { echo "core-done 不存在，核心链路尚未完成，不能续跑"; exit 1; }
[ -f "$STATE/defer-done" ] && { echo "软件包队列已经完成（defer-done 存在）"; exit 0; }

[ -r /etc/memory-guard/config ] && . /etc/memory-guard/config
DEFER_MIN_MB=${DEFER_MIN_MB:-200}
SWAP_MIN_MB=${SWAP_MIN_MB:-80}
MAX_LOAD=${MAX_LOAD:-6}

m=$(awk '/^MemAvailable:/{print int($2/1024)}' /proc/meminfo 2>/dev/null)
s=$(awk '/^SwapFree:/{print int($2/1024)}' /proc/meminfo 2>/dev/null)
l=$(cut -d' ' -f1 /proc/loadavg 2>/dev/null)
[ -n "$m" ] || m=0
[ -n "$s" ] || s=0
[ -n "$l" ] || l=99
if awk -v m="$m" -v s="$s" -v l="$l" -v mm="$DEFER_MIN_MB" -v sm="$SWAP_MIN_MB" -v lm="$MAX_LOAD" \
	'BEGIN { exit !(m < mm || s < sm || l >= lm) }' || \
	[ -f /var/run/dsh-guard/pause-heavy ] || [ -f /var/run/memory-guard/pause-defer ]; then
	echo "资源仍不足：MemAvailable=${m}MB SwapFree=${s}MB load=${l}（门槛：内存>${DEFER_MIN_MB}MB swap>${SWAP_MIN_MB}MB load<${MAX_LOAD}）；先释放内存/等待恢复再续跑"
	exit 1
fi

rm -f "$STATE/defer-paused"
/etc/init.d/boot-orchestrator restart
echo "已重启 boot-orchestrator，继续未完成的软件包队列（已完成的服务不会重复）"
