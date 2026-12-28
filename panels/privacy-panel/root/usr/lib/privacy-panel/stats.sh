#!/bin/sh
# Summarize blocked queries from the dnsmasq query log as JSON.

PATH=/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
LOG=/tmp/privacy-panel-dns.log

if [ ! -r "$LOG" ]; then
	printf '{"total":0,"today":0,"top":[],"recent":[]}\n'
	exit 0
fi

cat "$LOG" 2>/dev/null | awk -v mon="$(date +%b)" -v day="$(date +%d)" '
function esc(s) {
	gsub(/\\/, "\\\\", s)
	gsub(/"/, "\\\"", s)
	return s
}
BEGIN {
	cap = 30
	total = 0
	today = 0
	nrec = 0

	# DHCP leases: expiry mac ip hostname clientid
	while ((getline line < "/tmp/dhcp.leases") > 0) {
		n = split(line, a)
		if (n >= 4) {
			host = (a[4] == "*" ? "" : a[4])
			lmac[a[3]] = a[2]
			lname[a[3]] = host
		}
	}
	close("/tmp/dhcp.leases")
	lname["127.0.0.1"] = "路由器本机"
	lname["::1"] = "路由器本机"

	# ARP fallback for clients that have no active DHCP lease.
	while ((getline line < "/proc/net/arp") > 0) {
		n = split(line, a)
		if (n >= 4 && a[1] ~ /^[0-9]+\./) amac[a[1]] = a[4]
	}
	close("/proc/net/arp")
}
{
	idx = 0
	for (i = 1; i <= NF; i++) {
		if ($i == "config") { idx = i; break }
	}
	if (idx == 0) next
	if ($(idx + 2) != "is" || $(idx + 3) != "NXDOMAIN") next
	dom = $(idx + 1)
	cl = $(idx - 1)
	sub(/\/[0-9]+$/, "", cl)
	# Ignore localhost/internal reverse lookups; only count LAN clients.
	if (cl == "127.0.0.1" || cl == "::1") next
	if (dom ~ /:/ || dom ~ /\.arpa$/ || dom !~ /[a-z]/) next
	total++
	count[dom]++
	if ($1 == mon && ($2 + 0) == (day + 0)) today++
	slot = nrec % cap
	rt[slot] = $1 " " $2 " " $3
	rd[slot] = dom
	rc[slot] = cl
	nrec++
}
END {
	n = 0
	for (d in count) { n++; ds[n] = d }
	topn = (n < 10 ? n : 10)
	printf "{\"total\":%d,\"today\":%d,\"top\":[", total + 0, today + 0
	for (i = 1; i <= topn; i++) {
		best = 0
		for (j = 1; j <= n; j++) {
			if (ds[j] == "") continue
			if (best == 0 || count[ds[j]] > count[ds[best]]) best = j
		}
		if (best == 0) break
		d = ds[best]
		ds[best] = ""
		if (i > 1) printf ","
		printf "{\"domain\":\"%s\",\"count\":%d}", esc(d), count[d]
	}
	printf "],\"recent\":["
	start = nrec - cap
	if (start < 0) start = 0
	first = 1
	for (i = nrec - 1; i >= start; i--) {
		slot = i % cap
		if (!first) printf ","
		first = 0
		c = rc[slot]
		mac = lmac[c]
		if (mac == "") mac = amac[c]
		name = lname[c]
		printf "{\"time\":\"%s\",\"domain\":\"%s\",\"client\":\"%s\",\"name\":\"%s\",\"mac\":\"%s\"}", esc(rt[slot]), esc(rd[slot]), esc(c), esc(name), esc(mac)
	}
	printf "]}\n"
}
'
