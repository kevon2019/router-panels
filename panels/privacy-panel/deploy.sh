#!/bin/sh
# Install/update the privacy panel on this OpenWrt/QWRT router.
# Safe to run repeatedly: it preserves the existing config, lists and password.

PATH=/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
umask 022

SRC=$(cd "$(dirname "$0")" && pwd)
ROOT="$SRC/root"
PP_DIR=/etc/privacy-panel
PP_LISTS="$PP_DIR/lists"

[ "$(id -u)" = "0" ] || { echo "请使用 root 运行" >&2; exit 1; }
[ -d "$ROOT" ] || { echo "找不到 root 目录: $ROOT" >&2; exit 1; }

if [ -x /usr/sbin/dsh-preflight.sh ]; then
	/usr/sbin/dsh-preflight.sh heavy || { echo "资源检查未通过，已停止" >&2; exit 1; }
fi

stamp=$(date '+%Y%m%d-%H%M%S')
backup="$PP_DIR/backup/$stamp"
mkdir -p "$backup" && chmod 700 "$backup"
for f in /etc/config/firewall /etc/config/dhcp /etc/dnsmasq.conf /etc/firewall.user; do
	[ -f "$f" ] && cp -a "$f" "$backup/" 2>/dev/null || true
done

mkdir -p \
	/usr/lib/privacy-panel \
	/usr/share/privacy-panel \
	/usr/lib/lua/luci/controller \
	/usr/lib/lua/luci/view \
	/www/privacy \
	/www/cgi-bin \
	"$PP_LISTS" \
	"$PP_LISTS/auto" \
	"$PP_DIR/dnsmasq.d" \
	"$PP_DIR/ai" \
	"$PP_DIR/ai/reports" \
	/etc/init.d

cp -a "$ROOT/usr/lib/privacy-panel/." /usr/lib/privacy-panel/
chmod 755 /usr/lib/privacy-panel/*.sh
cp -a "$ROOT/usr/share/privacy-panel/doh.txt" /usr/share/privacy-panel/doh.txt
chmod 644 /usr/share/privacy-panel/doh.txt
cp -a "$ROOT/usr/share/privacy-panel/auto-sources-ads.txt" /usr/share/privacy-panel/auto-sources-ads.txt
chmod 644 /usr/share/privacy-panel/auto-sources-ads.txt
cp -a "$ROOT/usr/share/privacy-panel/auto-catalog-candidates.json" /usr/share/privacy-panel/auto-catalog-candidates.json
chmod 644 /usr/share/privacy-panel/auto-catalog-candidates.json
cp -a "$ROOT/usr/share/privacy-panel/auto-groups.default.json" /usr/share/privacy-panel/auto-groups.default.json
chmod 644 /usr/share/privacy-panel/auto-groups.default.json
cp -a "$ROOT/usr/share/privacy-panel/ad-rules.default.json" /usr/share/privacy-panel/ad-rules.default.json
chmod 644 /usr/share/privacy-panel/ad-rules.default.json
cp -a "$ROOT/usr/share/privacy-panel/video-safe-domains.txt" /usr/share/privacy-panel/video-safe-domains.txt
chmod 644 /usr/share/privacy-panel/video-safe-domains.txt
cp -a "$ROOT/usr/share/privacy-panel/video-trigger-domains.txt" /usr/share/privacy-panel/video-trigger-domains.txt
chmod 644 /usr/share/privacy-panel/video-trigger-domains.txt
cp -a "$ROOT/www/privacy/index.html" /www/privacy/index.html
chmod 644 /www/privacy/index.html
cp -a "$ROOT/www/cgi-bin/privacy" /www/cgi-bin/privacy
chmod 755 /www/cgi-bin/privacy
cp -a "$ROOT/usr/lib/lua/luci/controller/privacy.lua" /usr/lib/lua/luci/controller/privacy.lua
chmod 644 /usr/lib/lua/luci/controller/privacy.lua
cp -a "$ROOT/usr/lib/lua/luci/view/privacy.htm" /usr/lib/lua/luci/view/privacy.htm
chmod 644 /usr/lib/lua/luci/view/privacy.htm
cp -a "$ROOT/etc/init.d/privacy-panel" /etc/init.d/privacy-panel
chmod 755 /etc/init.d/privacy-panel
cp -a "$ROOT/etc/init.d/privacy-video-dns" /etc/init.d/privacy-video-dns
chmod 755 /etc/init.d/privacy-video-dns

if [ ! -f "$PP_DIR/config" ]; then
	cp "$ROOT/etc/privacy-panel/config.default" "$PP_DIR/config"
	lan_if=$(uci -q get network.lan.device 2>/dev/null || true)
	if [ -n "$lan_if" ]; then
		sed -i "s/^LAN_IF=.*/LAN_IF=$lan_if/" "$PP_DIR/config"
	fi
fi
for kv in ENABLE_PRIVACY=1 ENABLE_ADS_AUTO=0 ENABLE_ADV_AUTO=0 ENABLE_AI_UPDATE=1; do
	key=${kv%%=*}
	grep -q "^$key=" "$PP_DIR/config" || printf '%s\n' "$kv" >> "$PP_DIR/config"
done
for kv in AD_PROFILE=daily AD_AUTO_VIDEO=0 AD_AUTO_VIDEO_TTL=900; do
	key=${kv%%=*}
	grep -q "^$key=" "$PP_DIR/config" || printf '%s\n' "$kv" >> "$PP_DIR/config"
done
for kv in AUTO_UPDATE_MEM_MIN=300; do
	key=${kv%%=*}
	grep -q "^$key=" "$PP_DIR/config" || printf '%s\n' "$kv" >> "$PP_DIR/config"
done
chmod 600 "$PP_DIR/config"
chmod 755 "$PP_DIR"
chmod 755 "$PP_LISTS"
chmod 755 "$PP_DIR/dnsmasq.d"
chmod 755 "$PP_LISTS/auto"
chmod 755 "$PP_DIR/ai"
chmod 755 "$PP_DIR/ai/reports"
if [ ! -s "$PP_DIR/auto-groups.json" ]; then
	cp "$ROOT/usr/share/privacy-panel/auto-groups.default.json" "$PP_DIR/auto-groups.json"
	chmod 644 "$PP_DIR/auto-groups.json"
fi
# v2 introduces curated smart groups (balanced/light/video/full and
# privacy/malware). Replace the old built-in presets, keep user-created
# groups, and activate the new smart default once; never touch later edits.
groups_ver=$(jq -r '.version // 1' "$PP_DIR/auto-groups.json" 2>/dev/null)
case "$groups_ver" in ''|*[!0-9]*) groups_ver=1 ;; esac
if [ "$groups_ver" -lt 2 ]; then
	jq --slurpfile def "$ROOT/usr/share/privacy-panel/auto-groups.default.json" '
		. as $cur
		| ($def[0]) as $d
		| .version = ($d.version // 2)
		| reduce ($d.categories | keys[]) as $cat (.;
			.categories[$cat] as $cc
			| .categories[$cat].groups = (
				($d.categories[$cat].groups | map(select(.builtin == true)))
				+ (($cc.groups // []) | map(select((.builtin // false) != true)))
			)
			| .categories[$cat].active_group = "recommended"
		)
	' "$PP_DIR/auto-groups.json" > "$PP_DIR/auto-groups.json.tmp" &&
		mv "$PP_DIR/auto-groups.json.tmp" "$PP_DIR/auto-groups.json" &&
		chmod 644 "$PP_DIR/auto-groups.json"
fi
if [ ! -s "$PP_DIR/ad-rules.json" ]; then
	cp "$ROOT/usr/share/privacy-panel/ad-rules.default.json" "$PP_DIR/ad-rules.json"
	chmod 644 "$PP_DIR/ad-rules.json"
fi
if [ -s "$PP_DIR/ad-rules.json" ]; then
	jq 'def base: {domain_allow:[],domain_block:[],ip_allow:[],ip_block:[],ip6_allow:[],ip6_block:[]}; .daily = (base + (.daily // {})) | .video = (base + (.video // {}))' \
		"$PP_DIR/ad-rules.json" > "$PP_DIR/ad-rules.json.tmp" &&
		mv "$PP_DIR/ad-rules.json.tmp" "$PP_DIR/ad-rules.json" &&
		chmod 644 "$PP_DIR/ad-rules.json"
fi
if [ ! -f "$PP_DIR/auto-sources.txt" ]; then
	cp "$ROOT/etc/privacy-panel/auto-sources.default" "$PP_DIR/auto-sources.txt"
	chmod 644 "$PP_DIR/auto-sources.txt"
fi

for f in custom.txt allow.txt macs.txt; do
	[ -f "$PP_DIR/$f" ] || : > "$PP_DIR/$f"
	chmod 644 "$PP_DIR/$f"
done

if [ ! -s "$PP_LISTS/A.txt" ] || [ ! -s "$PP_LISTS/B.txt" ] || [ ! -s "$PP_DIR/iplist.txt" ]; then
	echo "下载初始清单…"
	/usr/lib/privacy-panel/update-lists.sh || { echo "清单下载或校验失败，已停止" >&2; exit 1; }
fi

if [ ! -s "$PP_DIR/auto-catalog.json" ]; then
	/usr/lib/privacy-panel/refresh-auto-catalog.sh || true
fi

# Persist the firewall include for future firewall reloads/boots.
uci -q set firewall.privacy_panel=include
uci -q set firewall.privacy_panel.type=script
uci -q set firewall.privacy_panel.path=/usr/lib/privacy-panel/firewall.sh
uci -q set firewall.privacy_panel.reload=1
uci -q commit firewall || { echo "写入 firewall UCI 失败" >&2; exit 1; }

# The DNS config include is added by apply-dns.sh if missing.
/usr/lib/privacy-panel/apply-dns.sh || { echo "应用 dnsmasq 配置失败" >&2; exit 1; }
/usr/lib/privacy-panel/firewall.sh || { echo "应用防火墙规则失败" >&2; exit 1; }

/etc/init.d/privacy-panel enable >/dev/null 2>&1
/etc/init.d/privacy-video-dns enable >/dev/null 2>&1
/etc/init.d/privacy-panel restart >/dev/null 2>&1

# Let LuCI rebuild its menu index with the new "services/privacy" entry.
rm -f /tmp/luci-indexcache /tmp/luci-indexcache.* 2>/dev/null

new_password=""
if [ ! -f "$PP_DIR/passwd" ]; then
	new_password=$(openssl rand -hex 10) || { echo "无法生成面板密码" >&2; exit 1; }
	. /usr/lib/privacy-panel/common.sh
	set_password "$new_password" || { echo "保存面板密码失败" >&2; exit 1; }
fi

echo
echo "拦截控制面板已部署。"
echo "访问地址: http://192.168.1.254/privacy/"
if [ -n "$new_password" ]; then
	echo "初始密码: $new_password"
else
	echo "面板密码保持不变（忘记可运行 /usr/lib/privacy-panel/reset-password.sh）。"
fi
echo "默认启用: A 级清单、DNS 强制劫持、运营商 IP 兜底、查询日志。"
echo "默认关闭: B 级清单、DoH 域名、DoT 853 拦截。"
echo "备份目录: $backup"
echo
