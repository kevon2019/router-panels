#!/bin/sh
# Resolve a domain through the local dnsmasq and return a small JSON result.

PATH=/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
d="$1"

out=$(timeout 6 nslookup "$d" 127.0.0.1 2>&1)
rc=$?
status="error"
if printf '%s\n' "$out" | grep -q 'NXDOMAIN'; then
	status="nxdomain"
elif printf '%s\n' "$out" | grep -Eq 'Address [0-9]+:'; then
	status="resolved"
elif [ "$rc" = "124" ]; then
	status="timeout"
fi

answers=$(printf '%s\n' "$out" | awk '
	/canonical name =/ { sub(/^.*canonical name = /, ""); print "CNAME " $0 }
	/Address [0-9]+:/ { sub(/^.*Address [0-9]+: /, ""); print "A " $0 }
' | head -n 10)
ans_json=$(printf '%s\n' "$answers" | jq -R -s 'split("\n") | map(select(length > 0))')
jq -n --arg status "$status" --argjson answers "$ans_json" '{status: $status, answers: $answers}'
