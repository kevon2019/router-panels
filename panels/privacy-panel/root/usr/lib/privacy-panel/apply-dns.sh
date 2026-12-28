#!/bin/sh
# Generate the dnsmasq block/log config from the active lists and reload dnsmasq
# only when something actually changed.  A second, opt-in dnsmasq view on
# 127.0.0.1-style LAN port 5300 serves the cautious video profile for clients
# that the auto-video detector has selected.

PATH=/usr/sbin:/usr/bin:/sbin:/bin
. /usr/lib/privacy-panel/common.sh

log() { logger -t privacy-panel "$*" 2>/dev/null; }
fail() { say "privacy-panel: $*"; log "dns apply failed: $*"; exit 1; }

tmp=$(mktemp -d /tmp/privacy-panel-dns.XXXXXX) || fail "mktemp failed"
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
ad_profile=$(cfg_get AD_PROFILE)
case "$ad_profile" in daily|video) ;; *) ad_profile=daily ;; esac
auto_video=0
is_enabled AD_AUTO_VIDEO && auto_video=1
ai_on=0
is_enabled ENABLE_AI_UPDATE && ai_on=1
log_enabled=0
if is_enabled ENABLE_STATS || [ "$auto_video" = 1 ]; then
	log_enabled=1
fi

[ -d "$PP_DIR" ] || fail "missing $PP_DIR"
[ -d "$PP_LISTS" ] || mkdir -p "$PP_LISTS" || fail "cannot create lists directory"

# dnsmasq 2.92 rejects duplicate log-facility directives. Save the exact
# original line, then let this panel own the single log-facility line.
cp "$PP_DNSMASQ_CONF" "$tmp/dnsmasq.conf.orig" 2>/dev/null || true
if [ ! -f "$PP_LOGFAC_STATE" ]; then
	orig_line=$(grep -m1 '^log-facility=' "$PP_DNSMASQ_CONF" 2>/dev/null || true)
	printf '%s\n' "${orig_line:-__NONE__}" > "$PP_LOGFAC_STATE" || fail "cannot save log-facility state"
	chmod 600 "$PP_LOGFAC_STATE" 2>/dev/null
fi

include_line="conf-dir=$PP_DNSMASQ_DIR"
if ! grep -qxF "$include_line" "$PP_DNSMASQ_CONF" 2>/dev/null; then
	{
		printf '\n# privacy-panel (managed): load persistent privacy block/log config\n'
		printf '%s\n' "$include_line"
	} >> "$PP_DNSMASQ_CONF" || fail "cannot modify $PP_DNSMASQ_CONF"
fi

if [ "$log_enabled" = "1" ]; then
	desired_logfac="log-facility=$PP_LOG"
else
	saved_logfac=$(head -n 1 "$PP_LOGFAC_STATE" 2>/dev/null)
	if [ "$saved_logfac" = "__NONE__" ]; then
		desired_logfac=""
	else
		desired_logfac="$saved_logfac"
	fi
fi
awk -v desired="$desired_logfac" '
	BEGIN { done = 0 }
	/^log-facility=/ {
		if (!done && desired != "") { print desired; done = 1 }
		next
	}
	{ print }
	END { if (!done && desired != "") print desired }
' "$PP_DNSMASQ_CONF" > "$tmp/dnsmasq.conf.new" || fail "cannot rewrite log-facility"
cat "$tmp/dnsmasq.conf.new" > "$PP_DNSMASQ_CONF" || fail "cannot update $PP_DNSMASQ_CONF"

conf_changed=0
if ! cmp -s "$PP_DNSMASQ_CONF" "$tmp/dnsmasq.conf.orig"; then
	conf_changed=1
fi

# Privacy base is the same in both ad contexts; only the ad/advanced layers
# differ.  Keep custom privacy domains here rather than in the ad profile.
: > "$tmp/privacy.base"
if is_enabled ENABLE_PRIVACY; then
	if is_enabled ENABLE_A; then
		[ -r "$PP_LISTS/A.txt" ] || fail "A list missing"
		cat "$PP_LISTS/A.txt" >> "$tmp/privacy.base"
	fi
	if is_enabled ENABLE_B; then
		[ -r "$PP_LISTS/B.txt" ] || fail "B list missing"
		cat "$PP_LISTS/B.txt" >> "$tmp/privacy.base"
	fi
	[ -r "$PP_DIR/custom.txt" ] && cat "$PP_DIR/custom.txt" >> "$tmp/privacy.base"
	if [ "$ai_on" = "1" ] && [ -r "$PP_AI_CUSTOM" ]; then
		cat "$PP_AI_CUSTOM" >> "$tmp/privacy.base"
	fi
	if is_enabled ENABLE_DOH && [ -r "$PP_DOH" ]; then
		cat "$PP_DOH" >> "$tmp/privacy.base"
	fi
fi

: > "$tmp/allow"
[ -r "$PP_DIR/allow.txt" ] && cat "$PP_DIR/allow.txt" > "$tmp/allow"

cat > "$tmp/protected" <<'EOF'
captive.apple.com
connect.rom.miui.com
connectivitycheck.cbg-app.huawei.com
connectivitycheck.gstatic.com
connectivitycheck.platform.dbankcloud.cn
connectivitycheck.platform.hicloud.com
connectivitycheck.platform.hihonorcloud.com
connectivitycheck.platform.honor.com
connectivitycheck.platform.huawei.com
detectportal.firefox.com
networkcheck.kde.org
nmcheck.gnome.org
www.gstatic.com
www.msftconnecttest.com
www.msftncsi.com
EOF

# Build one complete domain list for a context.  Rule scope is intentionally
# only the ads layer; the advanced layer remains independent.
build_profile_list() {
	profile="$1"
	out="$2"
	: > "$out"
	if [ -s "$tmp/privacy.base" ]; then
		LC_ALL=C sort -u "$tmp/privacy.base" > "$out.base"
		cat "$out.base" >> "$out"
	fi
	if is_enabled ENABLE_ADS_AUTO; then
		: > "$tmp/ads.$profile"
		[ -r "$PP_LISTS/ads-auto.txt" ] && cat "$PP_LISTS/ads-auto.txt" >> "$tmp/ads.$profile"
		if [ "$ai_on" = "1" ] && [ -r "$PP_AI_ADS" ]; then
			cat "$PP_AI_ADS" >> "$tmp/ads.$profile"
		fi
		LC_ALL=C sort -u "$tmp/ads.$profile" > "$tmp/ads.$profile.uniq" || fail "cannot sort ads list"
		if [ "$profile" = "video" ] && [ -r "$PP_VIDEO_ALLOW" ]; then
			LC_ALL=C sort -u "$PP_VIDEO_ALLOW" > "$tmp/video-allow.uniq"
			awk 'NR == FNR { a[$0] = 1; next } !($0 in a)' \
				"$tmp/video-allow.uniq" "$tmp/ads.$profile.uniq" > "$tmp/ads.$profile.video-base"
			mv "$tmp/ads.$profile.video-base" "$tmp/ads.$profile.uniq"
		fi
		if [ -r "$PP_AD_RULES" ]; then
			jq -r --arg p "$profile" '.[$p].domain_block[]?' "$PP_AD_RULES" >> "$tmp/ads.$profile.uniq" 2>/dev/null
			LC_ALL=C sort -u "$tmp/ads.$profile.uniq" > "$tmp/ads.$profile.with-block"
			mv "$tmp/ads.$profile.with-block" "$tmp/ads.$profile.uniq"
		fi
		: > "$tmp/ads-allow.$profile"
		if [ -r "$PP_AD_RULES" ]; then
			jq -r --arg p "$profile" '.[$p].domain_allow[]?' "$PP_AD_RULES" >> "$tmp/ads-allow.$profile" 2>/dev/null
		fi
		if [ -s "$tmp/ads-allow.$profile" ]; then
			LC_ALL=C sort -u "$tmp/ads-allow.$profile" > "$tmp/ads-allow.$profile.uniq"
			awk 'NR == FNR { a[$0] = 1; next } !($0 in a)' \
				"$tmp/ads-allow.$profile.uniq" "$tmp/ads.$profile.uniq" > "$tmp/ads.$profile.filtered"
			cat "$tmp/ads.$profile.filtered" >> "$out"
		else
			cat "$tmp/ads.$profile.uniq" >> "$out"
		fi
	fi
	if [ "$profile" = "daily" ] && is_enabled ENABLE_ADV_AUTO && [ -r "$PP_LISTS/adv-auto.txt" ]; then
		cat "$PP_LISTS/adv-auto.txt" >> "$out"
		if [ "$ai_on" = "1" ] && [ -r "$PP_AI_ADV" ]; then
			cat "$PP_AI_ADV" >> "$out"
		fi
	fi
	LC_ALL=C sort -u "$out" > "$out.uniq" || fail "cannot sort $profile list"
	mv "$out.uniq" "$out"
	if [ -s "$tmp/allow" ]; then
		awk 'NR == FNR { a[$0] = 1; next } !($0 in a)' \
			"$tmp/allow" "$out" > "$out.allow"
		mv "$out.allow" "$out"
	fi
	if [ -s "$tmp/protected" ]; then
		awk 'NR == FNR { p[$0] = 1; next } !($0 in p)' \
			"$tmp/protected" "$out" > "$out.protected"
		mv "$out.protected" "$out"
	fi
}

build_profile_list daily "$tmp/profile.daily"
build_profile_list video "$tmp/profile.video"

main_profile_file="$tmp/profile.$ad_profile"
{
	printf '# managed by privacy-panel; edits will be overwritten\n'
	awk 'length($0) > 0 { print "address=/" $0 "/" }' "$main_profile_file"
	awk 'length($0) > 0 { print "server=/" $0 "/#" }' "$tmp/allow"
} > "$tmp/10-block.conf"

{
	printf '# managed by privacy-panel; edits will be overwritten\n'
	awk 'length($0) > 0 { print "address=/" $0 "/" }' "$tmp/profile.video"
	awk 'length($0) > 0 { print "server=/" $0 "/#" }' "$tmp/allow"
} > "$tmp/10-block-video.conf"

LAN_IP=$(lan_ipv4)
video_config_ready=0
if [ -n "$LAN_IP" ]; then
	{
		printf '# managed by privacy-panel; edits will be overwritten\n'
		printf 'port=%s\n' "$PP_VIDEO_PORT"
		printf 'listen-address=%s\n' "$LAN_IP"
		printf 'bind-interfaces\n'
		printf 'user=dnsmasq\n'
		printf 'group=dnsmasq\n'
		printf 'cache-size=4096\n'
		printf 'no-resolv\n'
		printf 'local-service\n'
		printf 'domain-needed\n'
		printf 'bogus-priv\n'
		printf 'stop-dns-rebind\n'
		printf 'rebind-localhost-ok\n'
		printf 'edns-packet-max=1232\n'
		printf 'local=/lan/\n'
		printf 'domain=lan\n'
		printf 'expand-hosts\n'
		printf 'addn-hosts=/tmp/hosts\n'
		printf 'dhcp-leasefile=/tmp/dhcp.leases\n'
		printf 'conf-dir=/tmp/dnsmasq.d\n'
		printf 'server=127.0.0.1#7853\n'
		[ -r "$PP_DNSMASQ_CONF" ] && grep '^server=/' "$PP_DNSMASQ_CONF" 2>/dev/null
		printf 'conf-file=%s/10-block.conf\n' "$PP_VIDEO_DNSMASQ_DIR"
		if [ "$log_enabled" = "1" ]; then
			printf 'log-queries=extra\n'
			printf 'log-facility=%s\n' "$PP_LOG"
		fi
	} > "$tmp/video-dnsmasq.conf"
	video_config_ready=1
fi

if [ "$log_enabled" = "1" ]; then
	printf 'log-queries=extra\n' > "$tmp/00-log.conf"
	: >> "$PP_LOG" 2>/dev/null
	chown dnsmasq:dnsmasq "$PP_LOG" 2>/dev/null
	chmod 640 "$PP_LOG" 2>/dev/null
else
	: > "$tmp/00-log.conf"
fi

mkdir -p "$PP_DNSMASQ_DIR" || fail "cannot create dnsmasq directory"
old="$tmp/old"
mkdir -p "$old"
for f in 00-log.conf 10-block.conf; do
	[ -f "$PP_DNSMASQ_DIR/$f" ] && cp "$PP_DNSMASQ_DIR/$f" "$old/$f"
done

for f in 00-log.conf 10-block.conf; do
	cp "$tmp/$f" "$PP_DNSMASQ_DIR/$f" || fail "install $f failed"
	chmod 644 "$PP_DNSMASQ_DIR/$f"
done

restore_old() {
	for f in 00-log.conf 10-block.conf; do
		if [ -f "$old/$f" ]; then
			cp "$old/$f" "$PP_DNSMASQ_DIR/$f" 2>/dev/null
		else
			rm -f "$PP_DNSMASQ_DIR/$f" 2>/dev/null
		fi
	done
	if [ "$conf_changed" = "1" ] && [ -f "$tmp/dnsmasq.conf.orig" ]; then
		cp "$tmp/dnsmasq.conf.orig" "$PP_DNSMASQ_CONF" 2>/dev/null
	fi
}

test_failed=0
seen=0
for cfg in /var/etc/dnsmasq.conf.*; do
	[ -f "$cfg" ] || continue
	seen=1
	if ! dnsmasq --test -C "$cfg" >"$tmp/dnsmasq-test.log" 2>&1; then
		test_failed=1
		tail -n 20 "$tmp/dnsmasq-test.log" >&2
		break
	fi
done
if [ "$seen" = "0" ]; then
	{
		printf 'port=0\nno-resolv\nno-hosts\n'
		printf 'conf-file=%s\n' "$PP_DNSMASQ_DIR/00-log.conf"
		printf 'conf-file=%s\n' "$PP_DNSMASQ_DIR/10-block.conf"
	} > "$tmp/fallback.conf"
	if ! dnsmasq --test -C "$tmp/fallback.conf" >"$tmp/dnsmasq-test.log" 2>&1; then
		test_failed=1
		tail -n 20 "$tmp/dnsmasq-test.log" >&2
	fi
fi

if [ "$test_failed" = "1" ]; then
	restore_old
	fail "dnsmasq config test failed"
fi

changed=$conf_changed
for f in 00-log.conf 10-block.conf; do
	if [ -f "$old/$f" ]; then
		cmp -s "$PP_DNSMASQ_DIR/$f" "$old/$f" || changed=1
	else
		changed=1
	fi
done

need_restart=$changed
if ! main_dnsmasq_running; then
	need_restart=1
fi

if [ "$need_restart" = "1" ]; then
	if ! /etc/init.d/dnsmasq restart >/dev/null 2>&1; then
		restore_old
		/etc/init.d/dnsmasq restart >/dev/null 2>&1
		fail "dnsmasq restart failed; restored previous config"
	fi
fi
if ! main_dnsmasq_running; then
	restore_old
	/etc/init.d/dnsmasq restart >/dev/null 2>&1
	fail "dnsmasq not running after apply; restored previous config"
fi

# Install the optional second view only after the primary view is healthy.
video_changed=0
video_old="$tmp/video-old"
mkdir -p "$video_old"
[ -f "$PP_VIDEO_DNSMASQ_DIR/10-block.conf" ] && cp "$PP_VIDEO_DNSMASQ_DIR/10-block.conf" "$video_old/10-block.conf"
[ -f "$PP_VIDEO_DNSMASQ_CONF" ] && cp "$PP_VIDEO_DNSMASQ_CONF" "$video_old/video-dnsmasq.conf"
video_test_ok=0
if [ "$video_config_ready" = "1" ]; then
	mkdir -p "$PP_VIDEO_DNSMASQ_DIR" || { log "video dns directory create failed"; }
	cp "$tmp/10-block-video.conf" "$PP_VIDEO_DNSMASQ_DIR/10-block.conf" 2>/dev/null || log "video block install failed"
	chmod 644 "$PP_VIDEO_DNSMASQ_DIR/10-block.conf" 2>/dev/null
	cp "$tmp/video-dnsmasq.conf" "$PP_VIDEO_DNSMASQ_CONF" 2>/dev/null || log "video config install failed"
	chmod 644 "$PP_VIDEO_DNSMASQ_CONF" 2>/dev/null
	if [ -f "$PP_VIDEO_DNSMASQ_CONF" ] && dnsmasq --test -C "$PP_VIDEO_DNSMASQ_CONF" >"$tmp/video-dnsmasq-test.log" 2>&1; then
		video_test_ok=1
	else
		log "video dnsmasq config test failed"
		[ -f "$video_old/10-block.conf" ] && cp "$video_old/10-block.conf" "$PP_VIDEO_DNSMASQ_DIR/10-block.conf" 2>/dev/null
		[ -f "$video_old/video-dnsmasq.conf" ] && cp "$video_old/video-dnsmasq.conf" "$PP_VIDEO_DNSMASQ_CONF" 2>/dev/null
		[ -f "$video_old/10-block.conf" ] || rm -f "$PP_VIDEO_DNSMASQ_DIR/10-block.conf" 2>/dev/null
		[ -f "$video_old/video-dnsmasq.conf" ] || rm -f "$PP_VIDEO_DNSMASQ_CONF" 2>/dev/null
	fi
	if [ "$video_test_ok" = "1" ]; then
		[ -f "$video_old/10-block.conf" ] && cmp -s "$PP_VIDEO_DNSMASQ_DIR/10-block.conf" "$video_old/10-block.conf" || video_changed=1
		[ -f "$video_old/video-dnsmasq.conf" ] && cmp -s "$PP_VIDEO_DNSMASQ_CONF" "$video_old/video-dnsmasq.conf" || video_changed=1
	fi
fi

if [ "$video_test_ok" = "1" ] && [ -x /etc/init.d/privacy-video-dns ]; then
	if [ "$video_changed" = "1" ] || ! grep -q ':14B4 ' /proc/net/udp /proc/net/tcp 2>/dev/null; then
		/etc/init.d/privacy-video-dns restart >/dev/null 2>&1 || log "video dnsmasq service restart failed"
	fi
fi

if [ "$log_enabled" != "1" ]; then
	rm -f "$PP_LOG" 2>/dev/null
fi

blocked=$(wc -l < "$main_profile_file" 2>/dev/null | tr -d ' ')
allowed=$(wc -l < "$tmp/allow" | tr -d ' ')
protected=$(wc -l < "$tmp/protected" | tr -d ' ')
video_blocked=$(wc -l < "$tmp/profile.video" | tr -d ' ')
ai_ads=0
[ -r "$PP_AI_ADS" ] && ai_ads=$(wc -l < "$PP_AI_ADS" 2>/dev/null | tr -d ' ')
ai_custom=0
[ -r "$PP_AI_CUSTOM" ] && ai_custom=$(wc -l < "$PP_AI_CUSTOM" 2>/dev/null | tr -d ' ')
ai_adv=0
[ -r "$PP_AI_ADV" ] && ai_adv=$(wc -l < "$PP_AI_ADV" 2>/dev/null | tr -d ' ')
[ -n "$ai_ads" ] || ai_ads=0
[ -n "$ai_custom" ] || ai_custom=0
[ -n "$ai_adv" ] || ai_adv=0
log "dns applied: blocked=$blocked allow=$allowed protected=$protected restarted=$need_restart video_blocked=$video_blocked video_ready=$video_test_ok auto_video=$auto_video ai_on=$ai_on ai_ads=$ai_ads ai_custom=$ai_custom ai_adv=$ai_adv"
exit 0
