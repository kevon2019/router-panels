#!/bin/sh
# qos-priority.sh — Linux CAKE upload priority + DSCP marking for the router.
# Config: /etc/config/qospriority
# Usage: qos-priority.sh apply | stop | firewall-rules

PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH

CFG=qospriority
LOG=/var/log/qos-priority.log
LOCK=/var/run/qos-priority.lock
FAIL=0

# Serialize apply/stop/firewall-rules: fw3 reload, WAN hotplug and the panel can
# overlap, and concurrent rule rebuilds would otherwise clobber each other.
got=0
for i in 1 2 3 4 5 6 7 8 9 10; do
	if mkdir "$LOCK" 2>/dev/null; then got=1; break; fi
	if [ -d "$LOCK" ]; then
		age=$(( $(date +%s) - $(stat -c %Y "$LOCK" 2>/dev/null || echo 0) ))
		[ "$age" -gt 60 ] && rmdir "$LOCK" 2>/dev/null
	fi
	sleep 1
done
[ "$got" = "1" ] || exit 0
trap 'rmdir "$LOCK" 2>/dev/null' EXIT

log() { echo "[$(date '+%F %T')] $*" >>"$LOG"; }
cfg() { uci -q get "$CFG.$1" 2>/dev/null; }

wan_list() {
	uci -q show "$CFG" 2>/dev/null | awk -F'[.=]' '$3=="wan" { print $2 }'
}

dev_of() {
	local w="$1" d=""
	d="$(ifstatus "$w" 2>/dev/null | jsonfilter -e '@.l3_device' 2>/dev/null)"
	if [ -z "$d" ]; then
		case "$w" in
			Wan10010) d="pppoe-Wan10010" ;;
			Wan10086) d="pppoe-Wan10086" ;;
			Wan5G) d="usb0" ;;
		esac
	fi
	echo "$d"
}

up_of() {
	ifstatus "$1" 2>/dev/null | jsonfilter -e '@.up' 2>/dev/null
}

valid_ipv4() {
	echo "$1" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}$' || return 1
	local o
	for o in $(echo "$1" | tr '.' ' '); do
		[ "$o" -le 255 ] 2>/dev/null || return 1
	done
	return 0
}

valid_mbps() {
	echo "$1" | grep -Eq '^[0-9]{1,5}$' || return 1
	[ "$1" -gt 0 ] && [ "$1" -le 10000 ]
}

build_mark_chain() {
	# IPv4 chain
	iptables -t mangle -N QOS_DSCP 2>/dev/null
	iptables -t mangle -F QOS_DSCP || return 1
	iptables -t mangle -C FORWARD -j QOS_DSCP 2>/dev/null || \
		iptables -t mangle -I FORWARD 1 -j QOS_DSCP || return 1

	# IPv6 chain (same port classes, no IPv4-only client rules)
	ip6tables -t mangle -N QOS_DSCP 2>/dev/null
	ip6tables -t mangle -F QOS_DSCP 2>/dev/null
	ip6tables -t mangle -C FORWARD -j QOS_DSCP 2>/dev/null || \
		ip6tables -t mangle -I FORWARD 1 -j QOS_DSCP 2>/dev/null

	local ip
	for ip in $(cfg main.high_clients); do
		valid_ipv4 "$ip" || { FAIL=1; log "skip invalid high client: $ip"; continue; }
		iptables -t mangle -A QOS_DSCP -i br-lan -s "$ip" -j DSCP --set-dscp 46 || { FAIL=1; log "failed high client: $ip"; }
	done
	for ip in $(cfg main.low_clients); do
		valid_ipv4 "$ip" || { FAIL=1; log "skip invalid low client: $ip"; continue; }
		iptables -t mangle -A QOS_DSCP -i br-lan -s "$ip" -j DSCP --set-dscp 8 || { FAIL=1; log "failed low client: $ip"; }
	done

	local cls dscp ports spec proto plist
	for cls in high video bulk; do
		[ "$(cfg "$cls.enabled")" = "1" ] || continue
		case "$cls" in
			high) dscp=46 ;;
			video) dscp=34 ;;
			bulk) dscp=8 ;;
		esac
		ports="$(cfg "$cls.ports")"
		for spec in $ports; do
			proto="${spec%%:*}"
			plist="${spec#*:}"
			[ "$proto" = "$plist" ] && continue
			case "$proto" in tcp|udp) ;; *) FAIL=1; log "skip invalid proto: $cls $spec"; continue ;; esac
			plist="$(echo "$plist" | tr '-' ':')"
			echo "$plist" | grep -Eq '^[0-9]+(:[0-9]+)?(,[0-9]+(:[0-9]+)?)*$' || {
				FAIL=1
				log "skip invalid ports: $cls $spec"
				continue
			}
			iptables -t mangle -A QOS_DSCP -i br-lan -p "$proto" \
				-m multiport --dports "$plist" -j DSCP --set-dscp "$dscp" || \
				{ FAIL=1; log "failed v4 rule: $cls $proto $plist"; }
			ip6tables -t mangle -A QOS_DSCP -i br-lan -p "$proto" \
				-m multiport --dports "$plist" -j DSCP --set-dscp "$dscp" 2>/dev/null || true
		done
	done
	return 0
}

apply_qdisc() {
	local shaping overhead w up dev mbps
	shaping="$(cfg main.shaping)"
	overhead="$(cfg main.overhead)"
	case "$overhead" in ''|*[!0-9]*) overhead=22 ;; esac

	for w in $(wan_list); do
		up="$(up_of "$w")"
		[ "$up" = "true" ] || continue
		dev="$(dev_of "$w")"
		[ -n "$dev" ] && [ -d "/sys/class/net/$dev" ] || { log "skip missing device: $w $dev"; continue; }
		if [ "$shaping" = "1" ]; then
			mbps="$(cfg "$w.upload_mbps")"
			if valid_mbps "$mbps"; then
				tc qdisc replace dev "$dev" root handle 1: cake \
					bandwidth "${mbps}mbit" diffserv4 nat overhead "$overhead" || \
					{ FAIL=1; log "tc cake failed: $w $dev ${mbps}mbit"; }
			else
				FAIL=1
				log "invalid upload_mbps '$mbps' for $w; use 10gbit (no throttle)"
				tc qdisc replace dev "$dev" root handle 1: cake \
					bandwidth 10gbit diffserv4 nat overhead "$overhead" || \
					{ FAIL=1; log "tc cake failed: $w $dev 10gbit"; }
			fi
		else
			# CAKE defaults to 100Mbit when bandwidth is omitted; use 10Gbit so
			# priorities/fairness stay available without throttling the link.
			tc qdisc replace dev "$dev" root handle 1: cake \
				bandwidth 10gbit diffserv4 nat overhead "$overhead" || \
				{ FAIL=1; log "tc cake failed: $w $dev 10gbit"; }
		fi
	done
}

stop_qos() {
	iptables -t mangle -D FORWARD -j QOS_DSCP 2>/dev/null
	iptables -t mangle -F QOS_DSCP 2>/dev/null
	iptables -t mangle -X QOS_DSCP 2>/dev/null
	ip6tables -t mangle -D FORWARD -j QOS_DSCP 2>/dev/null
	ip6tables -t mangle -F QOS_DSCP 2>/dev/null
	ip6tables -t mangle -X QOS_DSCP 2>/dev/null
	local w dev
	for w in $(wan_list); do
		dev="$(dev_of "$w")"
		[ -n "$dev" ] && [ -d "/sys/class/net/$dev" ] && \
			tc qdisc replace dev "$dev" root fq_codel 2>/dev/null
	done
}

case "$1" in
	apply)
		if [ "$(cfg main.enabled)" != "1" ]; then
			stop_qos
			exit 0
		fi
		build_mark_chain || { log "build mark chain failed"; exit 1; }
		apply_qdisc
		log "applied (shaping=$(cfg main.shaping), accel=$( [ -d /sys/module/ecm ] && echo on || echo off ), fail=$FAIL)"
		exit "$FAIL"
		;;
	firewall-rules)
		if [ "$(cfg main.enabled)" = "1" ]; then
			build_mark_chain || exit 1
			exit "$FAIL"
		fi
		;;
	stop)
		stop_qos
		log "stopped"
		;;
	*)
		echo "Usage: $0 apply|stop|firewall-rules" >&2
		exit 1
		;;
esac
