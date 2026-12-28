#!/bin/sh
# =============================================================================
# DeepSeek Harness (DSH) automatic updater for the router
#
# Query the npm "latest" version, install it into a staging prefix, reapply
# the two router-only compatibility fixes, stop the running panel, swap the
# tree, restart, verify local + public access, and roll back automatically on
# failure.  Runs only when a newer version exists.
#
# Cron triggers:
#   quarterly  -> 1 Jan / Apr / Jul / Oct, 02:30
#   semiannual -> 1 Jan / Jul, 03:00
#
# Manual diagnostics:
#   /usr/sbin/dsh-auto-update.sh manual --check
#   /usr/sbin/dsh-auto-update.sh manual --verify
#
# Log: /mnt/data/dsh-upgrade.log
# =============================================================================
set -u

export PATH=/mnt/apps/dsh/bin:/usr/sbin:/usr/bin:/sbin:/bin
export LD_PRELOAD=/mnt/apps/dsh/libmadvfix.so

NODE=/mnt/apps/dsh/bin/node
NPM_CLI=/mnt/apps/node24.22.3/lib/node_modules/npm/bin/npm-cli.js
HELPER=/usr/sbin/dsh-version-helper.cjs
PATCHER=/usr/sbin/dsh-local-patch.cjs
DSH_ROOT=/mnt/apps/dsh
GLOBAL=$DSH_ROOT/global
NEXT=$DSH_ROOT/next
LOG=/mnt/data/dsh-upgrade.log
LOCK=/var/run/dsh-upgrade.lock
SWAP_LOCK=/var/run/dsh-swap.lock
BACKUP_DIR=/mnt/data/dsh-backups
LOCAL_ENTRY=http://192.168.1.254/cgi-bin/dsh
PUBLIC_ENTRY=https://luci.example.com/cgi-bin/dsh
PUBLIC_DSH=https://dsh-tp.example.com/
MIN_FREE_KB=2500000

TRIGGER=manual
MODE=auto
for a in "$@"; do
	case "$a" in
		quarterly|semiannual|manual) TRIGGER=$a ;;
		--check|check) MODE=check ;;
		--verify|verify|--verify-only) MODE=verify ;;
		*) : ;;
	esac
done

CURRENT=
LATEST=
REGISTRY=
ENGINES=
NODE_VER=
OLD_URL=
NEW_URL=
PREV=
HOME_BAK=
PRE_EXTERNAL_OK=0

umask 022
mkdir -p /mnt/data

log() {
	printf '[%s] %s\n' "$(date '+%F %T')" "$*" >> "$LOG" 2>/dev/null
	logger -t dsh-auto-update "$*" 2>/dev/null
}

rotate_log() {
	[ -f "$LOG" ] || return 0
	[ "$(wc -c < "$LOG" 2>/dev/null || echo 0)" -gt 4194304 ] || return 0
	tail -c 2097152 "$LOG" > "$LOG.tmp" 2>/dev/null && mv "$LOG.tmp" "$LOG"
}

port_listen() {
	netstat -tln 2>/dev/null | grep -q ':3210 '
}

get_version_at() {
	local root=$1
	[ -f "$root/lib/node_modules/@deepseek-ai/dsh/package.json" ] || return 1
	"$NODE" "$HELPER" field version < "$root/lib/node_modules/@deepseek-ai/dsh/package.json" 2>/dev/null
}

query_latest() {
	local reg json v
	for reg in https://mirrors.cloud.tencent.com/npm https://registry.npmmirror.com https://registry.npmjs.org; do
		json=$(curl -4 -fsSL --max-time 30 "$reg/@deepseek-ai/dsh/latest" 2>/dev/null) || continue
		v=$(printf '%s' "$json" | "$NODE" "$HELPER" field version 2>/dev/null) || continue
		if [ -n "$v" ]; then
			LATEST=$v
			REGISTRY=$reg
			return 0
		fi
	done
	return 1
}

get_engines() {
	local reg meta
	for reg in "$REGISTRY" https://mirrors.cloud.tencent.com/npm https://registry.npmmirror.com https://registry.npmjs.org; do
		meta=$(curl -4 -fsSL --max-time 30 "$reg/@deepseek-ai/dsh/$LATEST" 2>/dev/null) || continue
		ENGINES=$(printf '%s' "$meta" | "$NODE" "$HELPER" field engines.node 2>/dev/null) || return 1
		return 0
	done
	return 1
}

verify_local() {
	local u jar page code
	u=$(head -n 1 /var/run/dsh-web.url 2>/dev/null)
	if [ -z "$u" ]; then
		log "verify-local: /var/run/dsh-web.url is empty"
		return 1
	fi
	jar=/tmp/dsh-verify-local.$$
	page=/tmp/dsh-verify-local-page.$$
	rm -f "$jar" "$page"
	code=$(curl -4 -fsSL --max-time 30 -c "$jar" -b "$jar" -o "$page" -w '%{http_code}' "$u" 2>/dev/null)
	if [ "$code" != "200" ] || ! grep -q 'DeepSeek Harness' "$page" 2>/dev/null; then
		log "verify-local: token page failed (http=$code)"
		rm -f "$jar" "$page"
		return 1
	fi
	code=$(curl -4 -s -o /dev/null -w '%{http_code}' --max-time 15 "$LOCAL_ENTRY" 2>/dev/null)
	if [ "$code" != "302" ]; then
		log "verify-local: stable entry $LOCAL_ENTRY failed (http=$code)"
		rm -f "$jar" "$page"
		return 1
	fi
	rm -f "$jar" "$page"
	return 0
}

verify_external() {
	local attempt=0 code jar page
	jar=/tmp/dsh-verify-pub.$$
	page=/tmp/dsh-verify-pub-page.$$
	while [ "$attempt" -lt 3 ]; do
		rm -f "$jar" "$page"
		code=$(curl -4 -fsSL --max-time 45 -c "$jar" -b "$jar" -o "$page" -w '%{http_code}' "$PUBLIC_ENTRY" 2>/dev/null)
		if [ "$code" = "200" ] && grep -q 'DeepSeek Harness' "$page" 2>/dev/null; then
			rm -f "$jar" "$page"
			return 0
		fi
		attempt=$((attempt + 1))
		if [ "$attempt" -lt 3 ]; then
			sleep 5
		fi
	done
	log "verify-external: $PUBLIC_ENTRY failed (last http=$code)"
	rm -f "$jar" "$page"
	return 1
}

check_bare_autologin() {
	local code
	code=$(curl -4 -s -o /dev/null -w '%{http_code}' --max-time 15 "$PUBLIC_DSH" 2>/dev/null)
	if [ "$code" = "302" ]; then
		log "bare-domain auto-login: OK (302)"
		return 0
	fi
	log "bare-domain auto-login: not active (http=$code); use $PUBLIC_ENTRY"
	return 1
}

stop_dsh() {
	local p pid cmd i
	/etc/init.d/dsh-web stop >/dev/null 2>&1
	sleep 1
	for p in /proc/[0-9]*; do
		pid=${p#/proc/}
		[ "$pid" = "$$" ] && continue
		[ "$pid" = "${PPID:-0}" ] && continue
		cmd=$(tr '\0' ' ' < "$p/cmdline" 2>/dev/null) || continue
		case "$cmd" in
			# Only the web instance: `lib/bin.js --profile headless` belongs to
			# the Smart Proxy panel's AI query and must not be killed here.
			*"/mnt/apps/dsh/run-web.sh"*|*"@deepseek-ai/dsh/lib/bin.js web"*)
				kill -9 "$pid" 2>/dev/null
				;;
		esac
	done
	i=0
	while [ "$i" -lt 30 ]; do
		port_listen || break
		i=$((i + 1))
		sleep 1
	done
	if port_listen; then
		log "stop_dsh: port 3210 is still listening"
		return 1
	fi
	return 0
}

start_dsh() {
	/etc/init.d/dsh-web start >/dev/null 2>&1
}

wait_new_url() {
	local old=$1 limit=${2:-120} i=0 u
	while [ "$i" -lt "$limit" ]; do
		u=$(head -n 1 /var/run/dsh-web.url 2>/dev/null)
		if [ -n "$u" ] && [ "$u" != "$old" ] && port_listen; then
			NEW_URL=$u
			return 0
		fi
		sleep 1
		i=$((i + 1))
	done
	return 1
}

rollback() {
	local failed failedhome lim
	lim=$(head -n 1 /var/run/dsh-web.url 2>/dev/null)
	log "ROLLBACK: target=$CURRENT failed=$LATEST"
	stop_dsh
	if [ -d "$GLOBAL" ]; then
		failed=$DSH_ROOT/global-failed-$LATEST-$(date +%Y%m%d%H%M%S)
		mv "$GLOBAL" "$failed" 2>/dev/null && log "ROLLBACK: new tree moved to $failed"
	fi
	if [ -d "$PREV" ]; then
		mv "$PREV" "$GLOBAL" 2>/dev/null || log "ROLLBACK: failed to restore $PREV"
	else
		log "ROLLBACK: previous tree $PREV missing"
	fi
	if [ -n "$HOME_BAK" ] && [ -f "$HOME_BAK" ]; then
		if [ -d /root/.dsh ]; then
			failedhome=$BACKUP_DIR/home-failed-$(date +%Y%m%d-%H%M%S)
			mv /root/.dsh "$failedhome" 2>/dev/null
		fi
		if tar -xzf "$HOME_BAK" -C /root >> "$LOG" 2>&1; then
			chmod 700 /root/.dsh 2>/dev/null
			log "ROLLBACK: /root/.dsh restored from $HOME_BAK"
		else
			log "ROLLBACK: failed to restore /root/.dsh from $HOME_BAK"
		fi
	fi
	start_dsh
	if wait_new_url "$lim" 120; then
		if verify_local; then
			log "ROLLBACK: local panel OK"
			if verify_external; then
				log "ROLLBACK: external panel OK"
			else
				log "ROLLBACK: external panel still failing (CF/network?)"
			fi
		else
			log "ROLLBACK: local panel verification failed"
		fi
	else
		log "ROLLBACK: old version did not become ready within timeout"
	fi
}

abort_before_stop() {
	log "$*"
	rm -rf "$NEXT"
	exit 1
}

install_stage() {
	local reg rc
	for reg in https://mirrors.cloud.tencent.com/npm https://registry.npmmirror.com https://registry.npmjs.org; do
		rm -rf "$NEXT"
		log "npm install @deepseek-ai/dsh@$LATEST from $reg"
		timeout 1800 "$NODE" --max-old-space-size=384 --max-semi-space-size=16 \
			"$NPM_CLI" install -g \
			--prefix "$NEXT" \
			--registry="$reg" \
			--cache=/.npm --prefer-offline --maxsockets=4 \
			--ignore-scripts --no-audit --no-fund \
			"@deepseek-ai/dsh@$LATEST" >> "$LOG" 2>&1
		rc=$?
		if [ "$rc" -eq 0 ] && [ -f "$NEXT/lib/node_modules/@deepseek-ai/dsh/package.json" ]; then
			return 0
		fi
		log "npm install from $reg failed (rc=$rc)"
	done
	rm -rf "$NEXT"
	return 1
}

# -----------------------------------------------------------------------------
# Start
# -----------------------------------------------------------------------------
rotate_log
log "=== trigger=$TRIGGER mode=$MODE start ==="

exec 9>"$LOCK"
if ! flock -n 9; then
	log "another update/check is running; exit"
	exit 0
fi

if [ ! -x "$NODE" ] || [ ! -f "$NPM_CLI" ] || [ ! -f "$HELPER" ] || [ ! -f "$PATCHER" ]; then
	log "required tooling missing; abort"
	exit 1
fi

if [ "$MODE" = "verify" ]; then
	if verify_local; then log "verify: local OK"; else log "verify: local FAIL"; exit 1; fi
	if verify_external; then log "verify: external OK"; else log "verify: external FAIL"; exit 1; fi
	check_bare_autologin || true
	exit 0
fi

CURRENT=$(get_version_at "$GLOBAL") || {
	log "cannot read current installed version; abort"
	exit 1
}
if ! query_latest; then
	log "cannot query npm for the latest @deepseek-ai/dsh; abort"
	exit 1
fi
log "current=$CURRENT latest=$LATEST source=$REGISTRY"

"$NODE" "$HELPER" gt "$LATEST" "$CURRENT"
cmp_rc=$?

if [ "$MODE" = "check" ]; then
	case "$cmp_rc" in
		0) log "check: update available ($CURRENT -> $LATEST)" ;;
		1) log "check: already latest ($CURRENT)" ;;
		*) log "check: semver compare failed (rc=$cmp_rc)" ; exit 1 ;;
	esac
	exit 0
fi

# No newer version: still record panel health, but change nothing.
if [ "$cmp_rc" -eq 1 ]; then
	log "already latest ($CURRENT); no update"
	if verify_local; then log "panel local: OK"; else log "panel local: FAIL"; fi
	if verify_external; then log "panel external: OK"; else log "panel external: FAIL"; fi
	check_bare_autologin || true
	exit 0
fi
if [ "$cmp_rc" -ne 0 ]; then
	log "semver compare failed (rc=$cmp_rc); abort"
	exit 1
fi

NODE_VER=$("$NODE" -v 2>/dev/null | sed 's/^v//')
if [ -z "$NODE_VER" ]; then
	log "cannot read node version; abort"
	exit 1
fi

if ! get_engines; then
	log "cannot fetch package metadata/engines for $LATEST; abort"
	exit 1
fi
if [ -n "$ENGINES" ]; then
	if ! "$NODE" "$HELPER" satisfies "$NODE_VER" "$ENGINES"; then
		log "skip: @deepseek-ai/dsh@$LATEST requires node '$ENGINES', router has $NODE_VER"
		exit 0
	fi
fi

# Wait for a quiet moment if the resource guard says heavy work is unsafe.
wait_i=0
while [ "$wait_i" -lt 6 ]; do
	if /usr/sbin/dsh-preflight.sh heavy >/dev/null 2>&1; then
		break
	fi
	log "resource check not ready (attempt $((wait_i + 1))/6); wait 300s"
	sleep 300
	wait_i=$((wait_i + 1))
done
if [ "$wait_i" -ge 6 ]; then
	log "resource check failed after retries; abort"
	exit 1
fi

# Old previous-version trees are not needed once we start a new upgrade: the
# current $GLOBAL is the rollback target until the swap.  Free the space first.
for d in "$DSH_ROOT"/global-prev-* "$DSH_ROOT"/global-failed-* "$DSH_ROOT"/global-stage; do
	[ -e "$d" ] || continue
	log "remove old tree $d"
	rm -rf "$d"
done
rm -rf "$NEXT"

FREE_KB=$(df -Pk / 2>/dev/null | awk 'NR==2 {print $4}')
[ -n "$FREE_KB" ] || FREE_KB=0
if [ "$FREE_KB" -lt "$MIN_FREE_KB" ]; then
	log "insufficient free space on /: ${FREE_KB}KB (need ${MIN_FREE_KB}KB); abort"
	exit 1
fi
log "free space on /: ${FREE_KB}KB"

log "staging install begins (this can take several minutes)"
if ! install_stage; then
	abort_before_stop "staging npm install failed"
fi

NEW_VER=$(get_version_at "$NEXT") || NEW_VER=
if [ "$NEW_VER" != "$LATEST" ]; then
	abort_before_stop "staged version mismatch: got '$NEW_VER', expected '$LATEST'"
fi

PATCH_OUT=$("$NODE" "$PATCHER" "$NEXT" 2>&1)
patch_rc=$?
printf '%s\n' "$PATCH_OUT" >> "$LOG"
if [ "$patch_rc" -ne 0 ]; then
	abort_before_stop "local patch helper failed (rc=$patch_rc)"
fi
case "$PATCH_OUT" in
	*"AUTOLOGIN=applied"*) log "auto-login patch applied to staged auth module" ;;
	*"AUTOLOGIN=already"*) log "auto-login already present in staged auth module" ;;
	*"AUTOLOGIN=skipped"*) log "auto-login skipped (upstream auth changed); stable external entry remains the supported path" ;;
	*"AUTOLOGIN=notfound"*) log "auth module not found in staging; auto-login skipped" ;;
	*) log "auto-login patch status unknown; inspect $LOG" ;;
esac

if [ -d "$NEXT/lib/node_modules/@deepseek-ai/dsh/node_modules/koffi" ] || [ -d "$NEXT/lib/node_modules/koffi" ]; then
	(
		cd "$NEXT/lib/node_modules/@deepseek-ai/dsh" || exit 1
		timeout 60 "$NODE" -e 'const k=require("koffi"); if (k.sizeof("void *") !== 8) process.exit(3); console.log("KOFFI_TEST_OK");'
	) >> "$LOG" 2>&1
	koffi_rc=$?
	if [ "$koffi_rc" -ne 0 ]; then
		abort_before_stop "koffi self-test failed (rc=$koffi_rc)"
	fi
fi

PRE_EXTERNAL_OK=0
if verify_external; then
	PRE_EXTERNAL_OK=1
	log "pre-upgrade external check OK"
else
	log "pre-upgrade external check FAILED (will not roll back solely for a pre-existing external failure)"
fi

OLD_URL=$(head -n 1 /var/run/dsh-web.url 2>/dev/null)

exec 8>"$SWAP_LOCK"
if ! flock -n 8; then
	abort_before_stop "another DSH swap is already in progress"
fi

if ! stop_dsh; then
	log "failed to stop current DSH cleanly; abort and try to keep old version up"
	start_dsh
	wait_new_url "$OLD_URL" 90 || true
	exit 1
fi

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
HOME_BAK=$BACKUP_DIR/home-$(date +%Y%m%d-%H%M%S).tar.gz
( umask 077; tar -czf "$HOME_BAK" -C /root .dsh ) >> "$LOG" 2>&1
tar_rc=$?
if [ "$tar_rc" -ne 0 ] || [ ! -s "$HOME_BAK" ]; then
	log "backup of /root/.dsh failed (rc=$tar_rc); abort and restart old DSH"
	start_dsh
	wait_new_url "$OLD_URL" 90 || true
	rm -f "$HOME_BAK"
	exit 1
fi
log "/root/.dsh backed up to $HOME_BAK"
ls -1t "$BACKUP_DIR"/home-*.tar.gz 2>/dev/null | sed -n '4,$p' | while read -r f; do
	rm -f "$f"
done
sync

PREV=$DSH_ROOT/global-prev-$CURRENT-$(date +%Y%m%d%H%M%S)
if ! mv "$GLOBAL" "$PREV"; then
	log "cannot move current tree to $PREV; abort and restart old DSH"
	start_dsh
	wait_new_url "$OLD_URL" 90 || true
	exit 1
fi
if ! mv "$NEXT" "$GLOBAL"; then
	log "cannot move staged tree into $GLOBAL; restoring old tree"
	mv "$PREV" "$GLOBAL" 2>/dev/null
	start_dsh
	wait_new_url "$OLD_URL" 90 || true
	exit 1
fi
log "swapped $CURRENT -> $LATEST (old tree kept at $PREV)"

start_dsh
if ! wait_new_url "$OLD_URL" 120; then
	log "new version did not produce a new panel URL within 120s"
	rollback
	exit 1
fi

RUNNING_VER=$(get_version_at "$GLOBAL") || RUNNING_VER=
if [ "$RUNNING_VER" != "$LATEST" ]; then
	log "runtime version mismatch: got '$RUNNING_VER', expected '$LATEST'"
	rollback
	exit 1
fi

if ! verify_local; then
	log "local panel verification failed after upgrade"
	rollback
	exit 1
fi
log "local panel verification OK"

if verify_external; then
	log "external panel verification OK"
else
	if [ "$PRE_EXTERNAL_OK" = "1" ]; then
		log "external panel regressed after upgrade; rolling back"
		rollback
		exit 1
	fi
	log "external panel check failed but was already failing before upgrade; keeping new version"
fi

check_bare_autologin || true

log "=== UPGRADE SUCCESS $CURRENT -> $LATEST (trigger=$TRIGGER) ==="
exit 0
