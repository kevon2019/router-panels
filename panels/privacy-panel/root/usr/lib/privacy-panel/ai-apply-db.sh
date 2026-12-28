#!/bin/sh
# Apply one AI research group to auto-groups.json and run the existing
# update-auto-lists.sh under the panel lock.  On any update failure the old
# auto-groups.json is restored; the worker keeps the pending group for a retry.
PATH=/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
. /usr/lib/privacy-panel/common.sh

category="${1:-}"
pending="${2:-}"
case "$category" in
	ads|adv) ;;
	*) echo "usage: $0 ads|adv <pending-group.json>" >&2; exit 2 ;;
esac
[ -s "$pending" ] || { echo "pending group file missing" >&2; exit 1; }

gid=$(jq -r '.group.id // empty' "$pending" 2>/dev/null)
jq -e '.group and (.group.id|type=="string") and (.group.id|length>0) and (.group.sources|type=="array") and (.group.sources|length>0)' "$pending" >/dev/null 2>&1 || {
	echo "invalid pending group JSON" >&2
	exit 1
}
[ -n "$gid" ] || { echo "missing group id" >&2; exit 1; }

mkdir -p "$PP_AI_DIR" 2>/dev/null || true
exec 9>"$PP_LOCK" 2>/dev/null || exit 1
if ! flock -w 120 9; then
	echo "panel lock timeout" >&2
	exit 75
fi

if [ ! -s "$PP_AUTO_GROUPS" ]; then
	cp "$PP_AUTO_GROUPS_DEFAULT" "$PP_AUTO_GROUPS" 2>/dev/null || { echo "auto-groups missing" >&2; exit 1; }
fi
bak=$(mktemp /tmp/privacy-ai-groups-old.XXXXXX) || exit 1
tmp=$(mktemp /tmp/privacy-ai-groups-new.XXXXXX) || { rm -f "$bak"; exit 1; }
cp -a "$PP_AUTO_GROUPS" "$bak" 2>/dev/null || { rm -f "$bak" "$tmp"; exit 1; }

jq --arg c "$category" --slurpfile pf "$pending" '
	($pf[0].group) as $g
	| .categories[$c] = (.categories[$c] // {})
	| .categories[$c].mode = "manual"
	| .categories[$c].groups = (((.categories[$c].groups // []) | map(select(.id != $g.id))) + [$g])
	| .categories[$c].active_group = $g.id
' "$PP_AUTO_GROUPS" > "$tmp" 2>/dev/null
if [ "$?" != "0" ] || ! jq -e --arg c "$category" --arg id "$gid" '.categories[$c].active_group == $id' "$tmp" >/dev/null 2>&1; then
	rm -f "$bak" "$tmp"
	echo "failed to update auto-groups.json" >&2
	exit 1
fi
mv "$tmp" "$PP_AUTO_GROUPS" || { rm -f "$bak" "$tmp"; echo "failed to install auto-groups.json" >&2; exit 1; }
chmod 644 "$PP_AUTO_GROUPS" 2>/dev/null

outlog="/tmp/privacy-panel-ai-db-$category.log"
update_script="${PP_AI_UPDATE_SCRIPT:-/usr/lib/privacy-panel/update-auto-lists.sh}"
"$update_script" --force --category "$category" > "$outlog" 2>&1
rc=$?
if [ "$rc" != "0" ]; then
	cp -a "$bak" "$PP_AUTO_GROUPS" 2>/dev/null
fi
rm -f "$bak" "$tmp"
tail -n 20 "$outlog" 2>/dev/null
exit "$rc"
