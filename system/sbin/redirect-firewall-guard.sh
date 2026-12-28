#!/bin/sh
# Keep the custom redirect firewall in sync with the OpenBox listener mode.
#
# OpenBox 面板生成的配置是 TUN（只有 7853/7891，没有 7892），而本机曾为
# redirect 模式安装过 OPENBOX_REDIR。只要 OPENBOX_REDIR 的 PREROUTING 跳转
# 还在、7892 却没人监听，局域网 TCP 就会被转到 7892，内核直接回 RST。
#
# 本守护以 /proc/net/tcp 中的 7892 监听状态为准：
#   * 7892 在监听  -> 确保 redirect 链和 PREROUTING 跳转存在
#   * 7892 不在监听 -> 撤掉 redirect 跳转（TUN / 直连模式），不再回 RST
#
# 它独立于 /opt/open-box，不随 OpenBox 版本、内核或配置升级而丢失。

PATH=/usr/sbin:/usr/bin:/sbin:/bin

PORT="${REDIR_PORT:-7892}"
CHAIN="${REDIR_CHAIN:-OPENBOX_REDIR}"
LAN_IF="${REDIR_LAN_IF:-br-lan}"
LAN_NET="${REDIR_LAN_NET:-192.168.1.0/24}"
CN_SET="${REDIR_CN_SET:-openbox_cn}"
SKIP_CN="${REDIR_SKIP_CN:-0}"
SETUP="${REDIR_SETUP:-/etc/openbox-redirect-setup.sh}"
LOG_TAG="${REDIR_GUARD_TAG:-redirect-guard}"
LOCK_FILE="${REDIR_GUARD_LOCK:-/var/run/redirect-firewall-guard.lock}"
TUN_IF="${REDIR_TUN_IF:-openbox-tun}"
TUN_RULE_PREF="${REDIR_TUN_RULE_PREF:-1999}"
ONCE=0
[ "$1" = "--once" ] && ONCE=1

log() { logger -t "$LOG_TAG" "$*" 2>/dev/null; }

port_hex=$(printf '%04X' "$PORT" 2>/dev/null)
[ -n "$port_hex" ] || port_hex=1ED4

listening() {
	grep -qE "^ *[0-9]+: [0-9A-Fa-f]+:${port_hex} [0-9A-Fa-f]+:0000 0A " \
		/proc/net/tcp /proc/net/tcp6 2>/dev/null
}

jump_count() {
	iptables -t nat -S PREROUTING 2>/dev/null | \
		grep -c -- "-i $LAN_IF -j $CHAIN"
}

chain_ok() {
	iptables -t nat -C "$CHAIN" -p tcp -j REDIRECT --to-ports "$PORT" >/dev/null 2>&1
}

cn_present() {
	[ "$SKIP_CN" = "1" ] && return 1
	iptables -t nat -C PREROUTING -i "$LAN_IF" \
		-m set --match-set "$CN_SET" dst -j RETURN >/dev/null 2>&1
}

remove_jump() {
	local n=0
	while [ "$n" -lt 20 ] && \
		iptables -t nat -D PREROUTING -i "$LAN_IF" -j "$CHAIN" >/dev/null 2>&1; do
		n=$((n + 1))
	done
}

remove_cn() {
	[ "$SKIP_CN" = "1" ] && return 0
	local n=0
	while [ "$n" -lt 20 ] && \
		iptables -t nat -D PREROUTING -i "$LAN_IF" \
			-m set --match-set "$CN_SET" dst -j RETURN >/dev/null 2>&1; do
		n=$((n + 1))
	done
}

tun_if_present() {
	ip link show "$TUN_IF" >/dev/null 2>&1
}

tun_rule_present() {
	ip rule show 2>/dev/null | grep -q "^${TUN_RULE_PREF}:"
}

ensure_tun_rule() {
	if ! tun_rule_present; then
		if ip rule add pref "$TUN_RULE_PREF" iif "$LAN_IF" lookup 2022 2>/dev/null; then
			log "TUN mode: inserted LAN priority rule pref $TUN_RULE_PREF (iif $LAN_IF lookup 2022) before mwan3"
		fi
	fi
}

remove_tun_rule() {
	local n=0
	while [ "$n" -lt 5 ] && ip rule del pref "$TUN_RULE_PREF" 2>/dev/null; do
		n=$((n + 1))
	done
}

setup_redirect() {
	REDIR_PORT="$PORT" \
	REDIR_CHAIN="$CHAIN" \
	REDIR_LAN_IF="$LAN_IF" \
	REDIR_LAN_NET="$LAN_NET" \
	REDIR_CN_SET="$CN_SET" \
	REDIR_SKIP_CN="$SKIP_CN" \
	REDIR_WAIT_SECONDS=0 \
	REDIR_LOCK_FILE="${REDIR_SETUP_LOCK:-/var/run/openbox-redirect-setup.lock}" \
	"$SETUP" >/dev/null 2>&1
}

log_mode() {
	[ "$1" = "$last_mode" ] && return 0
	last_mode="$1"
	if [ "$1" = up ]; then
		log "port $PORT is listening: redirect firewall should be active"
	else
		log "port $PORT is not listening: redirect firewall inactive (TUN/direct mode)"
	fi
}

sync_once() {
	if listening; then
		remove_tun_rule
		if [ "$(jump_count)" -ne 1 ] || ! chain_ok; then
			log "port $PORT listening but redirect chain/jump is incomplete; restoring"
			setup_redirect
		fi
		log_mode up
		return 0
	fi
	if [ "$(jump_count)" -gt 0 ] || cn_present; then
		remove_jump
		remove_cn
		log "port $PORT not listening; removed redirect jump and CN bypass (TUN/direct mode)"
	fi
	if tun_if_present; then
		ensure_tun_rule
	else
		remove_tun_rule
	fi
	log_mode down
	return 0
}

if [ "$ONCE" = "1" ]; then
	sync_once
	exit 0
fi

# mkdir-based lock: an fd-based flock is inherited by the short-lived `sleep`
# child, so a procd restart of this loop would immediately lose the lock race
# and stay dead until the next respawn.  Storing our PID avoids that.
LOCK_DIR="${LOCK_FILE}.d"
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
	oldpid=$(cat "$LOCK_DIR/pid" 2>/dev/null)
	if [ -n "$oldpid" ] && kill -0 "$oldpid" 2>/dev/null; then
		exit 0
	fi
	rm -rf "$LOCK_DIR"
	mkdir "$LOCK_DIR" 2>/dev/null || exit 0
fi
echo $$ > "$LOCK_DIR/pid"
cleanup() { rm -rf "$LOCK_DIR"; }
trap 'cleanup; exit 0' INT TERM
trap cleanup EXIT

last_mode=""
last_fail=0
while :; do
	if listening; then
		remove_tun_rule
		if [ "$(jump_count)" -ne 1 ] || ! chain_ok; then
			[ "$last_fail" = "0" ] && log "port $PORT listening; arming redirect firewall"
			setup_redirect
			if [ "$(jump_count)" = "1" ] && chain_ok; then
				last_fail=0
			else
				last_fail=1
			fi
		else
			last_fail=0
		fi
		log_mode up
	else
		if [ "$(jump_count)" -gt 0 ] || cn_present; then
			remove_jump
			remove_cn
			log "port $PORT not listening; removed redirect jump (TUN/direct mode)"
		fi
		if tun_if_present; then
			ensure_tun_rule
		else
			remove_tun_rule
		fi
		last_fail=0
		log_mode down
	fi
	sleep 1
done
