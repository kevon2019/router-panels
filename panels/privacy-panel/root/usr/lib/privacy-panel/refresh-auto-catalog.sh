#!/bin/sh
# Refresh GitHub star/update metadata for the automatic blocklist catalog.
# Only repositories pushed within the last 365 days are eligible; the ten
# highest-star eligible DNS-compatible repositories form the automatic pool.

PATH=/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
. /usr/lib/privacy-panel/common.sh

LOG=/tmp/privacy-panel-auto.log
log() {
	msg="$(date '+%Y-%m-%d %H:%M:%S') $*"
	printf '%s\n' "$msg" >> "$LOG" 2>/dev/null
	logger -t privacy-panel-catalog "$*" 2>/dev/null
}

[ -r "$PP_AUTO_CANDIDATES" ] || { log "candidate catalog missing"; exit 1; }
tmp=$(mktemp -d /tmp/privacy-panel-catalog.XXXXXX) || exit 1
trap 'rm -rf "$tmp"' EXIT HUP INT TERM
cp "$PP_AUTO_CANDIDATES" "$tmp/catalog.json" || exit 1

jq -r '.repos[] | [.id, .repo] | @tsv' "$PP_AUTO_CANDIDATES" > "$tmp/repos.tsv" || exit 1
repo_count="$(wc -l < "$tmp/repos.tsv" | tr -d ' ')"
rate_remaining="$(curl -fsSL --max-time 15 -A 'privacy-panel/1.0' \
	'https://api.github.com/rate_limit' 2>/dev/null | jq -r '.resources.core.remaining // 0' 2>/dev/null)"
case "$rate_remaining" in ''|*[!0-9]*) rate_remaining=0 ;; esac
if [ "$rate_remaining" -lt "$repo_count" ]; then
	log "catalog: GitHub API rate remaining=$rate_remaining, need=$repo_count"
	if [ -r "$PP_AUTO_CATALOG" ]; then
		exit 0
	fi
fi
ok=0
while IFS='	' read -r id repo; do
	[ -n "$id" ] && [ -n "$repo" ] || continue
	meta="$(curl -fsSL --max-time 20 --retry 2 --retry-delay 1 \
		-H 'Accept: application/vnd.github+json' -A 'privacy-panel/1.0' \
		"https://api.github.com/repos/$repo" 2>/dev/null)" || meta=""
	if [ -z "$meta" ]; then
		log "catalog: GitHub API failed for $repo"
		continue
	fi
	stars="$(printf '%s' "$meta" | jq -r '.stargazers_count // empty' 2>/dev/null)"
	pushed="$(printf '%s' "$meta" | jq -r '.pushed_at // empty' 2>/dev/null)"
	archived="$(printf '%s' "$meta" | jq -r 'if .archived then "true" else "false" end' 2>/dev/null)"
	[ -n "$stars" ] && [ -n "$pushed" ] || continue
	jq --arg id "$id" --argjson stars "$stars" --arg pushed "$pushed" --argjson archived "$archived" '
		.repos |= map(if .id == $id then .stars = $stars | .pushed_at = $pushed | .archived = $archived else . end)
	' "$tmp/catalog.json" > "$tmp/catalog.new" || continue
	mv "$tmp/catalog.new" "$tmp/catalog.json" || exit 1
	ok=$((ok + 1))
done < "$tmp/repos.tsv"

if [ "$ok" -eq 0 ] && [ -r "$PP_AUTO_CATALOG" ]; then
	log "catalog: all GitHub API refreshes failed, keeping previous catalog"
	exit 0
fi

now="$(date +%s)"
cutoff="$(date -u -d "@$((now - 31536000))" '+%Y-%m-%d')"
updated="$(date '+%Y-%m-%d %H:%M:%S')"
jq --arg cutoff "$cutoff" --arg updated "$updated" --argjson now "$now" '
	.repos |= map(
		. as $r |
		.eligible = (((.pushed_at // "")[0:10]) >= $cutoff) |
		.variants |= map(
			. as $v |
			if ((.url // "") != "") then .
			else . + {url: ("https://raw.githubusercontent.com/" + $r.repo + "/" + $r.branch + "/" + $v.path)}
			end
		)
	)
	| . as $doc
	| ($doc.repos | map(select(.eligible)) | sort_by(-.stars) | .[:10] | map(.id)) as $top10
	| .top10 = $top10
	| .updated = $updated
	| .updated_epoch = $now
	| .cutoff = $cutoff
	| .criteria.max_age_days = 365
	| .criteria.top_n = 10
	| .repos |= map(.top10 = (.id as $id | ($top10 | index($id)) != null))
' "$tmp/catalog.json" > "$tmp/catalog.final" || { log "catalog: jq finalize failed"; exit 1; }

mkdir -p "$PP_DIR" || exit 1
mv "$tmp/catalog.final" "$PP_AUTO_CATALOG" || { log "catalog: install failed"; exit 1; }
chmod 644 "$PP_AUTO_CATALOG" 2>/dev/null
top="$(jq -r '(.top10 // []) | join(",")' "$PP_AUTO_CATALOG" 2>/dev/null)"
log "catalog: updated=$ok top10=$top cutoff=$cutoff"
exit 0
