#!/bin/sh
# IPv6 source-based egress policy for the two PPPoE WANs.
#
# mwan3's "balanced" IPv6 policy picks a WAN per flow at random. With two
# delegated prefixes that regularly sends a packet with ISP-A's source
# address out of ISP-B, where it is dropped (and vice versa).  Pin each
# current source prefix to the WAN that owns it instead:
#   prefixes of pppoe-Wan10010 -> mwan3 table 4 (Wan10010_6)
#   prefixes of pppoe-Wan10086 -> mwan3 table 5 (Wan10086_6)
#
# Priority 1500+ sits after Tailscale's rule (1370) and before mwan3's
# mark rules (2004/2005).  mwan3 stop flushes priorities 1000-3999, so this
# is re-applied by cron and by the interface hotplug hook.

PREF_BASE=1500
PREF_MAX=1599
LOCK_DIR=/var/run/v6-src-route.lock

log() {
	logger -t v6-src-route "$*" 2>/dev/null
}

# Serialize cron and hotplug invocations.
mkdir "$LOCK_DIR" 2>/dev/null || exit 0
trap 'rmdir "$LOCK_DIR" 2>/dev/null' 0 1 2 15

list_current() {
	ip -6 rule show 2>/dev/null | awk -v a="$PREF_BASE" -v b="$PREF_MAX" '
		{
			p=$1; sub(/:$/, "", p)
			if (p+0 >= a && p+0 <= b) {
				f=""; t=""
				for (i=1; i<=NF; i++) {
					if ($i == "from") f=$(i+1)
					if ($i == "lookup") t=$(i+1)
				}
				if (f != "" && t != "") print f" "t
			}
		}'
}

desired_rules() {
	for iface in Wan10010_6 Wan10086_6; do
		dev=$(ubus call network.interface."$iface" status 2>/dev/null | jq -r '.l3_device // .device // empty' 2>/dev/null)
		[ -n "$dev" ] || case "$iface" in
			Wan10010_6) dev=pppoe-Wan10010 ;;
			Wan10086_6) dev=pppoe-Wan10086 ;;
		esac
		[ -n "$dev" ] || continue
		table=$(ip -6 rule show 2>/dev/null | awk -v d="$dev" '
			index($0, " iif "d" ") > 0 {
				for (i=1; i<=NF; i++) if ($i == "lookup") { print $(i+1); exit }
			}')
		[ -n "$table" ] || continue
		ip -6 route show table main 2>/dev/null | awk -v d="$dev" -v tbl="$table" '
			$1 == "default" && $2 == "from" && index($0, " dev "d" ") > 0 { print $3" "tbl }
		'
	done
}

desired=$(desired_rules | sort -u)
current=$(list_current | sort -u)

[ "$desired" = "$current" ] && exit 0

# Remove every rule in our priority window, then rebuild it.
for p in $(ip -6 rule show 2>/dev/null | awk -v a="$PREF_BASE" -v b="$PREF_MAX" '
	{
		p=$1; sub(/:$/, "", p)
		if (p+0 >= a && p+0 <= b) print p
	}' | sort -u); do
	while ip -6 rule del pref "$p" 2>/dev/null; do :; done
done

pref=$PREF_BASE
echo "$desired" | while IFS=' ' read -r pfx table; do
	[ -n "$pfx" ] || continue
	if [ "$pref" -gt "$PREF_MAX" ]; then
		log "too many IPv6 source prefixes, stopping at pref $pref"
		break
	fi
	if ip -6 rule add pref "$pref" from "$pfx" lookup "$table" 2>/dev/null; then
		:
	else
		log "failed to add pref $pref from $pfx lookup $table"
	fi
	pref=$((pref + 1))
done

log "IPv6 source policy updated: $(echo "$desired" | tr '\n' ';')"
exit 0
