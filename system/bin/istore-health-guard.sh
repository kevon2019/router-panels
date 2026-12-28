#!/bin/sh
# =============================================================================
# iStore health guard: self-heal known breakage + verify all app entries.
#
# Modes:
#   boot    repair + static verification (called by /etc/init.d/istore-health)
#   run     repair + static verification + hourly HTTP verification (cron)
#   repair  apply known fixes only
#   check   static verification only
#   verify  force page-level HTTP verification (uses an active root LuCI session)
#   status  print last status files
#
# Design notes:
#   - Never changes user app configuration except restoring missing defaults.
#   - Heavy package operations go through the DSH opkg guard when present and
#     are rate-limited to one attempt per 30 minutes.
#   - Page-level checks are read-only and only use an existing authenticated
#     root session; the session id is never written to logs.
# =============================================================================

PATH=/usr/sbin:/usr/bin:/sbin:/bin:/mnt/apps/dsh/bin
LOG=/root/boot-logs/istore-health.log
STATUS=/root/boot-logs/istore-health-status.txt
HTTPSTATUS=/root/boot-logs/istore-health-http-status.txt
STATE=/var/run/istore-health
BASE=/usr/share/istore-health
CACHE=""

mkdir -p "$STATE" /root/boot-logs

log() {
	f="$LOG"
	if [ -f "$f" ]; then
		sz=$(wc -c < "$f" 2>/dev/null || echo 0)
		if [ "${sz:-0}" -gt 524288 ]; then
			mv -f "$f" "$f.1"
		fi
	fi
	printf '[%s] %s\n' "$(date '+%F %T')" "$*" >> "$f" 2>/dev/null
	logger -t istore-health "$*" 2>/dev/null
}

# Serialize with other runs (boot + cron)
exec 9>"$STATE/lock"
flock -w 30 9 || exit 0

invalidate_menu_cache() {
	rm -f /tmp/luci-indexcache*.json
	CACHE=""
}

ensure_menu_cache() {
	if [ -z "$CACHE" ] || [ ! -f "$CACHE" ]; then
		CACHE=$(ls -1t /tmp/luci-indexcache.*.json 2>/dev/null | head -1)
	fi
	if [ -z "$CACHE" ] || [ ! -f "$CACHE" ]; then
		# Any LuCI request (even the login page) builds the menu cache
		curl -s -m 10 -o /dev/null "http://127.0.0.1/cgi-bin/luci/" 2>/dev/null
		CACHE=$(ls -1t /tmp/luci-indexcache.*.json 2>/dev/null | head -1)
	fi
}

menu_status_path() {
	[ -n "$CACHE" ] && [ -f "$CACHE" ] || { echo NOCACHE; return; }
	st=$(jq -r --arg path "$1" '
		def walk($segs; $i; $node; $alias):
			if $node == null then
				(if $alias then "OK" else "MISSING" end)
			elif ($node.satisfied == false) then
				"UNSATISFIED"
			elif $i == ($segs | length) then
				"OK"
			else
				(($node.children[$segs[$i]]) // null) as $child |
				if $child == null then
					(if $alias then "OK" else "MISSING" end)
				else
					walk($segs; $i + 1; $child; ($alias or (($child.action?.type // "") == "alias")))
				end
			end;
		walk(($path | split("/")); 0; .; false)' "$CACHE" 2>/dev/null)
	[ -n "$st" ] || st=JQ_ERROR
	echo "$st"
}

menu_status_entry() {
	e="$1"
	case "$e" in
		"") echo EMPTY; return ;;
		/cgi-bin/luci) echo OK; return ;;
		/cgi-bin/luci/*) p=${e#/cgi-bin/luci/} ;;
		*) echo EXTERNAL; return ;;
	esac
	p=${p%%\?*}
	p=${p%%#*}
	[ -n "$p" ] || { echo OK; return; }
	menu_status_path "$p"
}

menu_action_function() {
	[ -n "$CACHE" ] && [ -f "$CACHE" ] || { echo NOCACHE; return; }
	jq -r --arg path "$1" '
		($path | split("/")) as $segs |
		reduce $segs[] as $s (.; .children[$s] // null) |
		if . == null then "" else (.action.function // "") end' "$CACHE" 2>/dev/null
}

pkg_installed() {
	awk -v p="$1" 'BEGIN{RS="";FS="\n";found=0} $0 ~ "^Package: "p"\n" {for(i=1;i<=NF;i++) if($i ~ /^Status:/ && $i ~ /installed$/) found=1} END{exit (found?0:1)}' /usr/lib/opkg/status 2>/dev/null
}

# --- known fixes -------------------------------------------------------------

fix_theme() {
	for n in header footer; do
		src="/usr/share/ucode/luci/template/themes/argon/$n.ut"
		dst="/usr/share/ucode/luci/template/themes/istorenas/$n.ut"
		[ -f "$src" ] || { log "WARN theme: argon template missing $src"; continue; }
		mkdir -p "$(dirname "$dst")"
		if [ ! -e "$dst" ]; then
			ln -sfn "../argon/$n.ut" "$dst"
			log "FIX theme: created $dst -> ../argon/$n.ut"
		fi
	done
}

fix_linkease_file() {
	[ -f /etc/config/linkease ] || return 0
	src="/usr/share/istore-health/zz_linkease_file_fix.lua"
	dst="/usr/lib/lua/luci/controller/zz_linkease_file_fix.lua"
	if [ ! -f "$src" ]; then
		log "WARN linkease-file: overlay source missing $src"
		return 0
	fi
	if [ ! -f "$dst" ] || ! cmp -s "$src" "$dst"; then
		mkdir -p "$(dirname "$dst")"
		cp -f "$src" "$dst"
		chmod 644 "$dst"
		log "FIX linkease-file: installed compatibility overlay"
		invalidate_menu_cache
	fi
}

fix_istore_backup_path() {
	f="/usr/libexec/istore/backup"
	if [ -f "$f" ] && ! grep -q '/rom/overlay/upper/usr/lib/opkg/info' "$f"; then
		if grep -q 'OPKG_INFO_DIR="/overlay/upper/usr/lib/opkg/info /ext_overlay/upper/usr/lib/opkg/info"' "$f"; then
			sed -i 's#OPKG_INFO_DIR="/overlay/upper/usr/lib/opkg/info /ext_overlay/upper/usr/lib/opkg/info"#OPKG_INFO_DIR="/overlay/upper/usr/lib/opkg/info /ext_overlay/upper/usr/lib/opkg/info /rom/overlay/upper/usr/lib/opkg/info"#' "$f"
			log "FIX istore-backup: added /rom/overlay/upper/usr/lib/opkg/info"
		else
			log "WARN istore-backup: userinstalled path pattern not found"
		fi
	fi
	if [ ! -s /etc/istore/app.list ] && [ -x /usr/libexec/istore/backup ]; then
		/usr/libexec/istore/backup backup >/dev/null 2>&1
		if [ -s /etc/istore/app.list ]; then
			log "FIX istore-applist: regenerated $(wc -l < /etc/istore/app.list) entries"
		else
			log "FAIL istore-applist: still empty after light backup"
		fi
	fi
}

fix_istore_update_api() {
	f="/usr/lib/lua/luci/controller/store.lua"
	[ -f "$f" ] || return 0
	if grep -q 'action ~= "update" and not validate_pkgname(pkg)' "$f" 2>/dev/null; then
		return 0
	fi
	if ! grep -q 'if not validate_pkgname(pkg) then' "$f" 2>/dev/null; then
		log "WARN istore-update-api: validate pattern not found"
		return 0
	fi
	awk 'BEGIN{n=0} {
		if ($0 ~ /^[[:space:]]*if not validate_pkgname\(pkg\) then/) {
			n++
			if (n == 2) sub(/if not validate_pkgname\(pkg\) then/, "if action ~= \"update\" and not validate_pkgname(pkg) then")
		}
		print
	}' "$f" > "$f.tmp" 2>/dev/null && mv -f "$f.tmp" "$f"
	if grep -q 'action ~= "update" and not validate_pkgname(pkg)' "$f" 2>/dev/null; then
		log "FIX istore-update-api: allow update without a package"
		invalidate_menu_cache
	else
		rm -f "$f.tmp"
		log "FAIL istore-update-api: patch not applied"
	fi
}

fix_istore_origin_first() {
	f="/bin/is-opkg"
	[ -f "$f" ] || return 0
	if grep -q 'DSHM_DISABLE_MIRROR' "$f" 2>/dev/null; then
		return 0
	fi
	if grep -q '^DISABLE_MIRROR=false$' "$f" 2>/dev/null; then
		sed -i 's/^DISABLE_MIRROR=false$/DISABLE_MIRROR=true # DSHM_DISABLE_MIRROR/' "$f"
		if grep -q 'DSHM_DISABLE_MIRROR' "$f"; then
			log "FIX istore-download: bypass slow mirror, use origin feed"
		else
			log "FAIL istore-download: mirror patch not applied"
		fi
	else
		log "WARN istore-download: DISABLE_MIRROR pattern not found"
	fi
}

fix_istore_task_archive() {
	f="/etc/init.d/tasks"
	[ -f "$f" ] || return 0
	if grep -q 'DSHM_ISTORE_ARCHIVE' "$f" 2>/dev/null; then
		return 0
	fi
	awk '
		/^_task_onstop\(\) \{/ { in_onstop = 1 }
		{ print }
		in_onstop && /local service=/ && !done {
			print "\t# DSHM_ISTORE_ARCHIVE"
			print "\t[ \"$task_id\" = \"istore\" ] && cp -f \"/var/log/tasks/$task_id.log\" /root/boot-logs/istore-last.log 2>/dev/null"
			done = 1
		}
	' "$f" > "$f.tmp" 2>/dev/null && mv -f "$f.tmp" "$f"
	if grep -q 'DSHM_ISTORE_ARCHIVE' "$f" 2>/dev/null; then
		log "FIX istore-task-log: archive last iStore task log"
	else
		rm -f "$f.tmp"
		log "FAIL istore-task-log: patch not applied"
	fi
}

fix_istore_repair_ui() {
	if [ -f "$BASE/zz_store_repair.lua" ]; then
		dst="/usr/lib/lua/luci/controller/zz_store_repair.lua"
		if ! cmp -s "$BASE/zz_store_repair.lua" "$dst" 2>/dev/null; then
			cp -f "$BASE/zz_store_repair.lua" "$dst" && chmod 644 "$dst"
			log "FIX istore-repair-ui: installed store repair controller"
			invalidate_menu_cache
		fi
	fi
	if [ -f "$BASE/istore-store-repair.sh" ]; then
		dst="/usr/bin/istore-store-repair.sh"
		if ! cmp -s "$BASE/istore-store-repair.sh" "$dst" 2>/dev/null; then
			cp -f "$BASE/istore-store-repair.sh" "$dst" && chmod 755 "$dst"
			log "FIX istore-repair-ui: installed store repair script"
		fi
	fi
	if [ -f "$BASE/istore-repair-button.js" ]; then
		dst="/www/luci-static/istore/repair-button.js"
		if ! cmp -s "$BASE/istore-repair-button.js" "$dst" 2>/dev/null; then
			cp -f "$BASE/istore-repair-button.js" "$dst" && chmod 644 "$dst"
			log "FIX istore-repair-ui: installed store repair button script"
		fi
	fi
	if [ -f /usr/lib/lua/luci/view/store/main.htm ] && ! grep -q 'repair-button.js' /usr/lib/lua/luci/view/store/main.htm 2>/dev/null; then
		awk '
			/<%\+footer%>/ {
				print "<script src=\"/luci-static/istore/repair-button.js?v=1\"></script>"
			}
			{ print }
		' /usr/lib/lua/luci/view/store/main.htm > /tmp/store-main.htm.tmp 2>/dev/null && mv -f /tmp/store-main.htm.tmp /usr/lib/lua/luci/view/store/main.htm && chmod 644 /usr/lib/lua/luci/view/store/main.htm
		if grep -q 'repair-button.js' /usr/lib/lua/luci/view/store/main.htm 2>/dev/null; then
			log "FIX istore-repair-ui: added one-click repair button to iStore page"
			invalidate_menu_cache
		else
			rm -f /tmp/store-main.htm.tmp
			log "FAIL istore-repair-ui: button insertion failed"
		fi
	fi
}

fix_openfog_pending() {
	for s in 30-run_post_update_cmd luci-fogvdn; do
		if [ -f "/etc/uci-defaults/$s" ]; then
			mkdir -p /root/boot-logs/openfog-deferred
			dst="/root/boot-logs/openfog-deferred/$s.$(date +%s)"
			if mv -f "/etc/uci-defaults/$s" "$dst" 2>/dev/null; then
				log "FIX openfog: deferred /etc/uci-defaults/$s -> $dst"
			fi
		fi
	done
}

ensure_vlmcsd_config() {
	[ -f /usr/lib/opkg/meta/vlmcsd.json ] || return 0
	if [ -s /etc/config/vlmcsd ]; then
		return 0
	fi
	if [ -f "$BASE/vlmcsd.config" ]; then
		cp -f "$BASE/vlmcsd.config" /etc/config/vlmcsd
		chmod 600 /etc/config/vlmcsd
		log "FIX vlmcsd: restored /etc/config/vlmcsd"
		invalidate_menu_cache
	else
		log "FAIL vlmcsd: default config $BASE/vlmcsd.config missing"
	fi
}

ensure_ddns_go_config() {
	[ -f /usr/lib/opkg/meta/ddnsgo.json ] || return 0
	if [ -s /etc/config/ddns-go ]; then
		return 0
	fi
	if [ -f "$BASE/ddns-go.config" ]; then
		cp -f "$BASE/ddns-go.config" /etc/config/ddns-go
		chmod 600 /etc/config/ddns-go
		log "FIX ddns-go: restored /etc/config/ddns-go"
		invalidate_menu_cache
	else
		log "FAIL ddns-go: default config $BASE/ddns-go.config missing"
	fi
}

pkg_busy() {
	for p in /proc/[0-9]*; do
		[ -r "$p/cmdline" ] || continue
		pid=${p#/proc/}
		[ "$pid" = "$$" ] && continue
		cmd=$(tr '\0' ' ' < "$p/cmdline" 2>/dev/null)
		case "$cmd" in
			*istore-health-guard*) continue ;;
			*is-opkg*|*"/bin/opkg"*|*"/usr/bin/opkg"*|*"opkg install"*|*"opkg upgrade"*|*"opkg remove"*)
				return 0 ;;
		esac
	done
	return 1
}

opkg_install() {
	if [ -x /mnt/apps/dsh/bin/opkg ]; then
		timeout 180 /mnt/apps/dsh/bin/opkg "$@" >/tmp/istore-health-opkg.out 2>&1
	else
		timeout 180 /bin/opkg "$@" >/tmp/istore-health-opkg.out 2>&1
	fi
}

try_fix_luci_docker() {
	[ -f /usr/lib/lua/luci/docker.lua ] && return 0
	grep -l 'docker-deps' /usr/lib/opkg/meta/*.json >/dev/null 2>&1 || return 0
	now=$(date +%s)
	last=$(cat "$STATE/last-try-luci-docker" 2>/dev/null || echo 0)
	[ $((now - last)) -lt 1800 ] && return 0
	echo "$now" > "$STATE/last-try-luci-docker"
	if pkg_busy; then
		log "DEFER luci-lib-docker: another opkg/is-opkg operation is running"
		return 0
	fi
	log "FIX luci-lib-docker: luci.docker missing, installing"
	opkg_install install luci-lib-docker
	rc=$?
	if [ -f /usr/lib/lua/luci/docker.lua ]; then
		log "FIX luci-lib-docker: installed OK"
	else
		log "FAIL luci-lib-docker: install rc=$rc $(tail -c 200 /tmp/istore-health-opkg.out 2>/dev/null | tr '\n' ' ')"
	fi
}

try_fix_ddns_go_pkg() {
	[ -f /usr/lib/opkg/meta/ddnsgo.json ] || return 0
	[ -f /www/luci-static/resources/view/ddns-go/config.js ] && return 0
	ipk="$BASE/luci-app-ddns-go_1.5.4_all.ipk"
	[ -f "$ipk" ] || { log "WARN ddns-go: local fix package missing $ipk"; return 0; }
	now=$(date +%s)
	last=$(cat "$STATE/last-try-ddns-go" 2>/dev/null || echo 0)
	[ $((now - last)) -lt 1800 ] && return 0
	echo "$now" > "$STATE/last-try-ddns-go"
	if pkg_busy; then
		log "DEFER luci-app-ddns-go: another opkg/is-opkg operation is running"
		return 0
	fi
	log "FIX luci-app-ddns-go: installed package incompatible, upgrading to bundled 1.5.4"
	opkg_install install --force-downgrade "$ipk"
	rc=$?
	if [ -f /www/luci-static/resources/view/ddns-go/config.js ]; then
		log "FIX luci-app-ddns-go: installed OK"
		rm -f /tmp/luci-indexcache*.json
		CACHE=""
	else
		log "FAIL luci-app-ddns-go: install rc=$rc $(tail -c 200 /tmp/istore-health-opkg.out 2>/dev/null | tr '\n' ' ')"
	fi
}

fix_meta_entry() {
	app="$1"
	pref="$2"
	f="/usr/lib/opkg/meta/$app.json"
	[ -f "$f" ] || { log "WARN meta missing: $app.json"; return 0; }
	cur=$(jq -r '.entry // ""' "$f" 2>/dev/null)
	[ "$cur" = "$pref" ] && return 0
	st_cur=$(menu_status_entry "$cur")
	# Respect a currently valid route (may be an intentional newer change)
	[ "$st_cur" = "OK" ] && return 0
	st_pref=$(menu_status_entry "$pref")
	if [ "$st_pref" != "OK" ]; then
		log "WARN entry fix skipped $app: current=$cur($st_cur) preferred=$pref($st_pref)"
		return 0
	fi
	if jq --arg e "$pref" '.entry = $e' "$f" > "$f.tmp" 2>/dev/null && mv "$f.tmp" "$f"; then
		log "FIX entry $app: $cur -> $pref"
		rm -f /tmp/cache/istore/installed.json
	else
		rm -f "$f.tmp"
		log "FAIL entry fix $app: jq/mv failed"
	fi
}

fix_meta_entries() {
	ensure_menu_cache
	if [ -z "$CACHE" ] || [ ! -f "$CACHE" ]; then
		log "WARN no LuCI menu cache; skipping entry check"
		return 0
	fi
	fix_meta_entry aria2 '/cgi-bin/luci/admin/nas/aria2'
	fix_meta_entry gowebdav '/cgi-bin/luci/admin/services/gowebdav'
	fix_meta_entry hd-idle '/cgi-bin/luci/admin/nas/hd_idle'
	fix_meta_entry kodexplorer '/cgi-bin/luci/admin/nas/kodexplorer'
	fix_meta_entry istorex '/cgi-bin/luci/admin/services/linkeasefull/open'
}

do_fixes() {
	fix_theme
	fix_linkease_file
	fix_istore_backup_path
	fix_istore_update_api
	fix_istore_origin_first
	fix_istore_task_archive
	fix_istore_repair_ui
	fix_openfog_pending
	ensure_vlmcsd_config
	try_fix_ddns_go_pkg
	ensure_ddns_go_config
	try_fix_luci_docker
}

# --- verification ------------------------------------------------------------

static_check() {
	ensure_menu_cache
	total=0
	fail=0
	skipped=0
	fail_list=""
	for f in /usr/lib/opkg/meta/*.json; do
		app=$(basename "$f" .json)
		total=$((total + 1))
		if ! jq -e . "$f" >/dev/null 2>&1; then
			fail=$((fail + 1))
			fail_list="$fail_list $app(JSON)"
			continue
		fi
		if jq -e '.broken == true' "$f" >/dev/null 2>&1; then
			fail=$((fail + 1))
			fail_list="$fail_list $app(BROKEN)"
			continue
		fi
		entry=$(jq -r '.entry // ""' "$f" 2>/dev/null)
		if [ -z "$entry" ]; then
			skipped=$((skipped + 1))
			continue
		fi
		st=$(menu_status_entry "$entry")
		case "$st" in
			OK) ;;
			EXTERNAL|EMPTY) skipped=$((skipped + 1)) ;;
			*)
				fail=$((fail + 1))
				fail_list="$fail_list $app($st)"
				;;
		esac
	done
	if grep -l 'docker-deps' /usr/lib/opkg/meta/*.json >/dev/null 2>&1 && [ ! -f /usr/lib/lua/luci/docker.lua ]; then
		fail=$((fail + 1))
		fail_list="$fail_list luci.docker(MISSING)"
	fi
	if [ -f /usr/libexec/istore/backup ] && ! grep -q '/rom/overlay/upper/usr/lib/opkg/info' /usr/libexec/istore/backup; then
		fail=$((fail + 1))
		fail_list="$fail_list istore-backup(OVERLAY_PATH)"
	fi
	if [ -f /usr/libexec/istore/backup ] && [ ! -s /etc/istore/app.list ]; then
		fail=$((fail + 1))
		fail_list="$fail_list istore-applist(EMPTY)"
	fi
	if [ -f /etc/uci-defaults/30-run_post_update_cmd ] || [ -f /etc/uci-defaults/luci-fogvdn ]; then
		fail=$((fail + 1))
		fail_list="$fail_list openfog-deploy(PENDING)"
	fi
	if [ -f /usr/lib/opkg/meta/openfog.json ]; then
		for p in app-meta-openfog luci-app-fogvdn luci-i18n-fogvdn-zh-cn; do
			pkg_installed "$p" || {
				fail=$((fail + 1))
				fail_list="$fail_list $p(UNREGISTERED)"
			}
		done
	fi
	if [ -f /etc/config/linkease ] && [ ! -f /var/run/linkease.sock ] && [ "$(uci -q get linkeasefull.@linkeasefull[0].enabled 2>/dev/null)" = "1" ]; then
		if [ "$(menu_action_function 'admin/services/linkease/file')" != "linkease_file_page" ] || [ "$(menu_action_function 'linkease')" != "linkease_backend_compat" ]; then
			fail=$((fail + 1))
			fail_list="$fail_list linkease-file(OVERRIDE_INACTIVE)"
		fi
	fi
	log "静态巡检: total=$total fail=$fail no_entry_or_external=$skipped${fail_list:+ failures:$fail_list}"
	{
		echo "last_static_check=$(date '+%F %T')"
		echo "static_total=$total"
		echo "static_failed=$fail"
		echo "static_no_entry_or_external=$skipped"
		echo "static_failures=$fail_list"
	} > "$STATUS" 2>/dev/null
	[ "$fail" -eq 0 ]
}

http_verify() {
	tmp="/tmp/istore-health-verify.$$"
	mkdir -p "$tmp"
	chmod 700 "$tmp"
	now=$(date +%s)

	ubus call session list 2>/dev/null > "$tmp/sessions.json"
	SID=$(jq -s -r 'map(select((.data.username // "") == "root" and (((.acls["access-group"] // {}) | keys | length) > 10) and ((.expires // 0) > 30))) | sort_by(.expires) | reverse | .[0].ubus_rpc_session // empty' "$tmp/sessions.json" 2>/dev/null)
	if [ -z "$SID" ]; then
		last_skip=$(cat "$STATE/last-http-skip-log" 2>/dev/null || echo 0)
		if [ $((now - last_skip)) -ge 3600 ]; then
			log "HTTP 巡检跳过: 当前没有可用的 root LuCI 会话"
			echo "$now" > "$STATE/last-http-skip-log"
		fi
		rm -rf "$tmp"
		return 0
	fi

	LANIP=$(uci -q get network.lan.ipaddr 2>/dev/null)
	[ -n "$LANIP" ] || LANIP=127.0.0.1
	case "$LANIP" in
		*:*) HOST="[$LANIP]" ;;
		*) HOST="$LANIP" ;;
	esac
	BASEURL="http://$HOST"
	printf '# Netscape HTTP Cookie File\n%s\tFALSE\t/\tFALSE\t0\tsysauth_sso\t%s\n' "$LANIP" "$SID" > "$tmp/cookies.txt"
	chmod 600 "$tmp/cookies.txt"

	total=0
	fail=0
	skipped=0
	fail_list=""
	aborted=0
	fm_result=SKIP
	fm_detail=""
	for f in /usr/lib/opkg/meta/*.json; do
		app=$(basename "$f" .json)
		entry=$(jq -r '.entry // ""' "$f" 2>/dev/null)
		if [ -z "$entry" ]; then
			skipped=$((skipped + 1))
			continue
		fi
		total=$((total + 1))
		case "$entry" in
			http://*|https://*) url="$entry" ;;
			/*) url="$BASEURL$entry" ;;
			*) url="$BASEURL/$entry" ;;
		esac
		code=$(curl -sk -L -m 15 --max-redirs 5 -D "$tmp/hdr" -o "$tmp/body" -w '%{http_code}' -b "$tmp/cookies.txt" -c "$tmp/cookies.txt" "$url" 2>/dev/null)
		note=""
		if grep -qi '^x-luci-login-required:' "$tmp/hdr" 2>/dev/null; then
			fail=$((fail + 1))
			fail_list="$fail_list $app(AUTH_REQUIRED)"
			log "HTTP FAIL $app [$entry] AUTH_REQUIRED (session expired?)"
			aborted=1
			break
		fi
		[ "$code" = "200" ] || note="$note HTTP_$code"
		grep -qE 'class="error500"|Runtime error' "$tmp/body" 2>/dev/null && note="$note RUNTIME"
		grep -q 'No page is registered' "$tmp/body" 2>/dev/null && note="$note NO_ROUTE"
		grep -q "Failed to load template" "$tmp/body" 2>/dev/null && note="$note TEMPLATE"
		grep -q "Theme fallback" "$tmp/body" 2>/dev/null && note="$note THEME"
		grep -q "Unable to compile" "$tmp/body" 2>/dev/null && note="$note COMPILE"
		grep -qE "module '[^']*' not found" "$tmp/body" 2>/dev/null && note="$note MODULE"
		if [ -n "$note" ]; then
			note=${note# }
			fail=$((fail + 1))
			fail_list="$fail_list $app($note)"
			log "HTTP FAIL $app [$entry] $note"
		fi
	done

	if [ "$aborted" = "0" ] && [ -f /etc/config/linkease ] && [ ! -f /var/run/linkease.sock ] && [ "$(uci -q get linkeasefull.@linkeasefull[0].enabled 2>/dev/null)" = "1" ]; then
		fm_meta=$(curl -sk -L -m 20 --max-redirs 8 -D "$tmp/fm.hdr" -o "$tmp/fm.body" -w '%{http_code} %{url_effective}' -b "$tmp/cookies.txt" -c "$tmp/cookies.txt" "$BASEURL/cgi-bin/luci/admin/services/linkease/file/" 2>/dev/null)
		fm_code=${fm_meta%% *}
		fm_url=${fm_meta#* }
		if [ "$fm_code" = "200" ] && [ "$fm_url" != "${fm_url%:19290/apps/*}" ]; then
			fm_result=OK
		else
			fm_result=FAIL
			fm_detail="HTTP=$fm_code final=$fm_url"
			log "HTTP FAIL linkease-file $fm_detail"
		fi
	fi

	rm -rf "$tmp"
	log "HTTP 巡检: 会话=$(printf '%.8s' "$SID"), total=$total fail=$fail no_entry=$skipped aborted=$aborted filemanager=$fm_result${fm_detail:+ ($fm_detail)}${fail_list:+ failures:$fail_list}"
	{
		echo "last_http_check=$(date '+%F %T')"
		echo "http_total=$total"
		echo "http_failed=$fail"
		echo "http_no_entry=$skipped"
		echo "http_aborted=$aborted"
		echo "http_filemanager=$fm_result"
		echo "http_filemanager_detail=$fm_detail"
		echo "http_failures=$fail_list"
	} > "$HTTPSTATUS" 2>/dev/null
	[ "$aborted" = "1" ] || echo "$now" > "$STATE/last-http-verify"
}

run_checks() {
	invalidate_menu_cache
	ensure_menu_cache
	fix_meta_entries
	static_check
}

mode="$1"
case "$mode" in
	boot)
		do_fixes
		run_checks
		;;
	run)
		do_fixes
		run_checks
		now=$(date +%s)
		last=$(cat "$STATE/last-http-verify" 2>/dev/null || echo 0)
		if [ $((now - last)) -ge 3600 ]; then
			http_verify
		fi
		;;
	repair)
		do_fixes
		;;
	check)
		run_checks
		;;
	verify)
		http_verify
		;;
	status)
		cat "$STATUS" "$HTTPSTATUS" 2>/dev/null
		;;
	*)
		echo "Usage: $0 {boot|run|repair|check|verify|status}" >&2
		exit 2
		;;
esac

exit 0
