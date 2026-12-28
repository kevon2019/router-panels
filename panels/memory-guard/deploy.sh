#!/bin/sh
# Install/update the memory / boot-sequence / service watchdog guard.
# Safe to run repeatedly. Preserves existing config and user thresholds.

PATH=/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
umask 022

SRC=$(cd "$(dirname "$0")" && pwd)
ROOT="$SRC/root"

[ "$(id -u)" = "0" ] || { echo "请使用 root 运行" >&2; exit 1; }
[ -d "$ROOT" ] || { echo "找不到 root 目录: $ROOT" >&2; exit 1; }

if [ -x /usr/sbin/dsh-preflight.sh ]; then
	/usr/sbin/dsh-preflight.sh heavy || { echo "资源检查未通过，已停止" >&2; exit 1; }
fi

stamp=$(date '+%Y%m%d-%H%M%S')
backup="/root/boot-logs/memory-guard-backup-$stamp"
mkdir -p "$backup" && chmod 700 "$backup"
for f in /etc/memory-guard/config /etc/boot-orchestrator/core.list \
	/etc/privacy-panel/config /usr/sbin/boot-orchestrator.sh \
	/usr/sbin/boot-resume-defer.sh /www/index.html \
	/etc/cloudflared/hostnames.txt /etc/cloudflared/tunnels.d/router-tunnel.hosts; do
	[ -f "$f" ] && cp -a "$f" "$backup/" 2>/dev/null
done

mkdir -p \
	/usr/lib/memory-guard \
	/etc/memory-guard \
	/etc/init.d \
	/www/guard \
	/www/cgi-bin \
	/usr/lib/lua/luci/controller \
	/usr/lib/lua/luci/view

cp -a "$ROOT/usr/lib/memory-guard/." /usr/lib/memory-guard/
chmod 755 /usr/lib/memory-guard/*.sh
cp -a "$ROOT/etc/memory-guard/config.default" /etc/memory-guard/config.default
chmod 644 /etc/memory-guard/config.default
if [ ! -f /etc/memory-guard/config ]; then
	cp "$ROOT/etc/memory-guard/config.default" /etc/memory-guard/config
fi
chmod 644 /etc/memory-guard/config

cp -a "$ROOT/etc/init.d/memory-guard" /etc/init.d/memory-guard
chmod 755 /etc/init.d/memory-guard
cp -a "$ROOT/usr/lib/lua/luci/controller/memoryguard.lua" /usr/lib/lua/luci/controller/memoryguard.lua
cp -a "$ROOT/usr/lib/lua/luci/view/memoryguard.htm" /usr/lib/lua/luci/view/memoryguard.htm
chmod 644 /usr/lib/lua/luci/controller/memoryguard.lua /usr/lib/lua/luci/view/memoryguard.htm

cp -a "$ROOT/www/guard/index.html" /www/guard/index.html
chmod 644 /www/guard/index.html
cp -a "$ROOT/www/cgi-bin/guard" /www/cgi-bin/guard
chmod 755 /www/cgi-bin/guard
if [ -f "$ROOT/www/index.html" ]; then
	cp -a "$ROOT/www/index.html" /www/index.html
	chmod 644 /www/index.html
fi

# Friendly names for the CF panel and local ingress references.
if [ -f /etc/cloudflared/hostnames.txt ] && ! grep -q '^systemguard\.example\.com|' /etc/cloudflared/hostnames.txt; then
	printf 'systemguard.example.com|80|时序内存守护狗管理面板\n' >> /etc/cloudflared/hostnames.txt
fi
if [ -f /etc/cloudflared/tunnels.d/router-tunnel.hosts ] && ! grep -q '^systemguard\.example\.com|' /etc/cloudflared/tunnels.d/router-tunnel.hosts; then
	printf 'systemguard.example.com|80|时序内存守护狗管理面板\n' >> /etc/cloudflared/tunnels.d/router-tunnel.hosts
fi

# Ensure the privacy panel keeps its 300MB auto-update floor.
if [ -f /etc/privacy-panel/config ] && ! grep -q '^AUTO_UPDATE_MEM_MIN=' /etc/privacy-panel/config; then
	printf 'AUTO_UPDATE_MEM_MIN=300\n' >> /etc/privacy-panel/config
	chmod 600 /etc/privacy-panel/config
fi

# The S* link is reconciled by boot-enforce against core.list at every boot.
if ! grep -qxF 'memory-guard' /etc/boot-orchestrator/core.list 2>/dev/null; then
	printf 'memory-guard\n' >> /etc/boot-orchestrator/core.list
fi

/etc/init.d/memory-guard enable >/dev/null 2>&1
/etc/init.d/memory-guard restart >/dev/null 2>&1 || /etc/init.d/memory-guard start >/dev/null 2>&1

# Rebuild LuCI menu index so the new "服务 → 时序内存守护狗管理" entry appears.
rm -f /tmp/luci-indexcache /tmp/luci-indexcache.* 2>/dev/null

echo "内存守护安装完成。备份：$backup"
echo "入口：http://192.168.1.254/guard/ （LuCI：服务 → 时序内存守护狗管理）"
echo "外网：https://systemguard.example.com/ （如未添加 ingress，执行 node $SRC/cf-systemguard.js）"
