#!/bin/sh
# iStore 自愈：确保 tasks 服务可用（QWRT 的 rc.common 缺 extra_command）、is-opkg 存在、自启已开
LOG=/var/log/istore-guard.log
log(){ echo "[$(date '+%F %T')] $*" >> "$LOG"; }
ok=1

# 1. tasks 初始化脚本的 extra_command 垫片
if ! grep -q "DSHM_EXTRA_CMD" /etc/init.d/tasks 2>/dev/null; then
	sed -i '1a\
# DSHM_EXTRA_CMD: QWRT 的 rc.common 没有 extra_command，补空实现\
command -v extra_command >/dev/null 2>&1 || extra_command() { :; }' /etc/init.d/tasks 2>/dev/null
	log "已补回 tasks 的 extra_command 垫片"
	ok=0
fi

# 2. 开机自启
[ -e /etc/rc.d/S49tasks ] || { /etc/init.d/tasks enable >/dev/null 2>&1; log "已启用 S49tasks"; ok=0; }

# 3. 任务执行能力自检
mkdir -p /var/log/tasks
/etc/init.d/tasks task_add istore_selftest "echo guard-ok > /tmp/istore-guard.out" >/dev/null 2>&1
sleep 2
if [ "$(cat /tmp/istore-guard.out 2>/dev/null)" = "guard-ok" ]; then
	rm -f /tmp/istore-guard.out
else
	log "任务执行失败，尝试重启 tasks"; /etc/init.d/tasks restart >/dev/null 2>&1
	ok=0
fi

# 4. is-opkg
[ -x /bin/is-opkg ] || { log "is-opkg 丢失"; ok=0; }

[ "$ok" = "1" ] || log "自愈动作已完成"
