#!/bin/sh
# =============================================================================
# DSH 路由器调试前置检查 / 一次性授权
#
#   dsh-preflight.sh heavy       检查内存/swap/负载，是否允许 docker pull / opkg install 等重任务
#   dsh-preflight.sh disruptive  检查 SSH/管理口/无重任务，生成 120 秒有效的一次性断网授权（需 --final）
#   dsh-preflight.sh reboot --final      同上（必须最后一步），生成 120 秒有效的一次性重启授权
#
# 授权文件：
#   /var/run/dsh-guard/allow-reboot    -> /sbin/reboot 守护读取并消费
#   /var/run/dsh-guard/allow-netdown   -> ifdown / wifi down 守护读取并消费
# =============================================================================
GUARD=/var/run/dsh-guard
LOG=/root/boot-logs/dangerous-ops.log
mkdir -p "$GUARD" /root/boot-logs
chmod 700 "$GUARD" 2>/dev/null

mem_avail() { awk '/^MemAvailable:/{print int($2/1024)}' /proc/meminfo 2>/dev/null; }
swap_free() { awk '/^SwapFree:/{print int($2/1024)}' /proc/meminfo 2>/dev/null; }
load1() { cut -d' ' -f1 /proc/loadavg 2>/dev/null; }
log() {
	printf '[%s] %s\n' "$(date '+%F %T')" "$*" >> "$LOG"
	logger -t dsh-guard "$*" 2>/dev/null
}

heavy_jobs() {
	local p pid comm cmd
	for p in /proc/[0-9]*; do
		[ -r "$p/cmdline" ] || continue
		pid=${p#/proc/}
		comm=$(cat "$p/comm" 2>/dev/null)
		case "$comm" in
			pgrep|grep|dsh-preflight.sh) continue ;;
		esac
		cmd=$(tr '\0' ' ' < "$p/cmdline" 2>/dev/null)
		# 排除 DSH 工具自身的包装/闸门进程（命令行里会出现关键字）
		case "$cmd" in
			"bash -c "*|"sh -c "*) continue ;;
			*"/mnt/apps/dsh/bin/docker"*|*"/mnt/apps/dsh/bin/opkg"*|*"/mnt/apps/dsh/bin/is-opkg"*|*"dsh-preflight.sh"*) continue ;;
		esac
		case "$cmd" in
			*"docker pull"*|*"docker create"*|*"docker run"*|*"install-batch.sh"*|*"pull"[0-9]*".sh"*|*"is-opkg install"*|*"opkg install"*)
				echo "$pid $comm"
				;;
		esac
	done | head -5
}

grant() { # $1=reboot|netdown
	/usr/sbin/dsh-disruptive-guard.sh arm "$1" --final || exit 1
}

grant_pull() {
	local token="$GUARD/allow-pull" exp
	exp=$(( $(date +%s) + 14400 ))
	echo "$exp" > "$token"
	chmod 600 "$token"
	log "GRANT pull token (4h, expiry $exp)"
	echo "已授权拉取镜像：$token（4 小时有效，只拉不启动）"
}

case "$1" in
pull)
	dfree=$(df -m /mnt/data 2>/dev/null | awk 'NR==2{print $4}')
	m=$(mem_avail); s=$(swap_free); l=$(load1)
	[ -n "$dfree" ] || dfree=0
	[ -n "$m" ] || m=0
	[ -n "$s" ] || s=0
	[ -n "$l" ] || l=99
	jobs=$(heavy_jobs)
	ok=1
	[ "$dfree" -lt 8192 ] && ok=0
	[ "$m" -lt 150 ] && ok=0
	[ "$s" -lt 25 ] && ok=0
	[ -f "$GUARD/pause-heavy" ] && ok=0
	[ -n "$jobs" ] && ok=0
	if [ "$ok" = "1" ]; then
		grant_pull
		exit 0
	fi
	echo "DSH 守护：当前不适合拉镜像。"
	echo "  MemAvailable=${m}MB（要求 >=150）  SwapFree=${s}MB（要求 >=25）  磁盘=${dfree}MB（要求 >=8192）  load=${l}"
	[ -f "$GUARD/pause-heavy" ] && echo "  pause-heavy 标志存在"
	[ -n "$jobs" ] && echo "  已有重任务: $jobs"
	log "BLOCK pull: mem=${m} swapfree=${s} disk=${dfree} jobs=${jobs}"
	exit 1
	;;
heavy)
	m=$(mem_avail); s=$(swap_free); l=$(load1)
	[ -n "$m" ] || m=0
	[ -n "$s" ] || s=0
	[ -n "$l" ] || l=99
	if [ -f "$GUARD/pause-heavy" ]; then
		echo "DSH 守护：资源守护狗已暂停重任务（内存/swap 过低），先释放内存。"
		log "BLOCK heavy: pause flag present"
		exit 1
	fi
	ok=1
	[ "$m" -lt 250 ] && ok=0
	[ "$s" -lt 120 ] && ok=0
	awk -v l="$l" 'BEGIN{exit !(l>8)}' && ok=0
	if [ "$ok" = "1" ]; then
		echo "资源检查通过：MemAvailable=${m}MB SwapFree=${s}MB load=${l}"
		exit 0
	fi
	echo "DSH 守护：资源不足，拒绝重任务。"
	echo "  MemAvailable=${m}MB（要求 >=250）  SwapFree=${s}MB（要求 >=120）  load=${l}（要求 <=8）"
	echo "  先停掉不必要的容器/后台任务，等内存恢复后再试；一次只跑一个重任务。"
	log "BLOCK heavy: mem=${m}MB swapfree=${s}MB load=${l}"
	jobs=$(heavy_jobs)
	[ -n "$jobs" ] && echo "  当前重任务 PID: $jobs"
	exit 1
	;;
disruptive|reboot|netdown)
	# 管理口 / SSH 必须在，避免断网后失联
	if ! pgrep -f '[d]ropbear' >/dev/null 2>&1; then
		echo "DSH 守护：dropbear 未运行，拒绝生成断网/重启授权。"
		log "BLOCK $1: dropbear not running"
		exit 1
	fi
	if ! ip -4 -o addr show br-lan 2>/dev/null | grep -q 'inet '; then
		echo "DSH 守护：br-lan 没有 IPv4，拒绝生成断网/重启授权。"
		log "BLOCK $1: br-lan no ipv4"
		exit 1
	fi
	jobs=$(heavy_jobs)
	if [ -n "$jobs" ]; then
		echo "DSH 守护：还有重任务在跑（PID: $jobs），先等它结束，避免中途重启/断网造成损坏。"
		log "BLOCK $1: heavy jobs $jobs"
		exit 1
	fi
	if [ "$1" != "disruptive" ] && [ "$2" != "--final" ]; then
		echo "DSH 守护：该动作必须是任务最后一步，请显式加 --final。"
		echo "  例：/usr/sbin/dsh-preflight.sh $1 --final"
		log "BLOCK $1: missing --final"
		exit 1
	fi
	if [ "$1" = "disruptive" ]; then
		echo "当前状态："
		echo "  WiFi SSID: $(iw dev 2>/dev/null | grep -c 'ssid') 个"
		echo "  Wan10010: $(ip -4 -o addr show pppoe-Wan10010 2>/dev/null | grep -c 'inet ')  Wan10086: $(ip -4 -o addr show pppoe-Wan10086 2>/dev/null | grep -c 'inet ')"
		echo "  MemAvailable: $(mem_avail)MB  SwapFree: $(swap_free)MB  load: $(load1)"
		echo "可选动作（必须放最后一步）："
		echo "  dsh-preflight.sh reboot --final   # 然后最后一步执行 /sbin/reboot"
		echo "  dsh-preflight.sh netdown --final  # 然后最后一步执行 ifdown/wifi down"
		exit 0
	fi
	if [ "$1" = "reboot" ]; then
		grant reboot
	else
		grant netdown
	fi
	;;
*)
	echo "用法: $0 {heavy|disruptive|reboot --final|netdown --final}"
	exit 1
	;;
esac
