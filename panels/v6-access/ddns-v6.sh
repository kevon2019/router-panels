#!/bin/sh
# Multi-WAN AAAA updater for *.v6.example.com.
# My additions are tagged with comment "v6ddns:<wan>"; other AAAA records are left alone.
set -u

PATH=/usr/sbin:/usr/bin:/sbin:/bin
BASE=/mnt/data/v6-access
ENV_FILE="$BASE/cloudflare.env"
RECORD='*.v6.example.com'
STATUS_FILE="$BASE/ddns-v6.status.json"
LOG_FILE="$BASE/ddns-v6.log"
LOCK_FILE="/var/run/v6-access-ddns.lock"
API_BASE="https://api.cloudflare.com/client/v4/zones"

log() {
    printf '%s %s\n' "$(date '+%F %T')" "$*" >> "$LOG_FILE"
}

# keep the log bounded
if [ -f "$LOG_FILE" ] && [ "$(wc -c < "$LOG_FILE")" -gt 200000 ]; then
    tail -c 100000 "$LOG_FILE" > "$LOG_FILE.tmp" && mv "$LOG_FILE.tmp" "$LOG_FILE"
fi

if [ ! -s "$ENV_FILE" ]; then
    log "ERROR: credential file missing"
    exit 1
fi
. "$ENV_FILE"
if [ -z "${CF_Token:-}" ] || [ -z "${CF_Zone_ID:-}" ]; then
    log "ERROR: CF_Token or CF_Zone_ID missing"
    exit 1
fi
API="$API_BASE/$CF_Zone_ID/dns_records"

exec 9>"$LOCK_FILE"
if ! flock -n 9; then
    exit 0
fi

TMP="$(mktemp /tmp/v6ddns.XXXXXX)" || exit 1
trap 'rm -f "$TMP"' EXIT

is_global_v6() {
    case "${1:-}" in
        2[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]:*|3[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]:*) return 0 ;;
        *) return 1 ;;
    esac
}

get_wan6() {
    wan="$1"
    dev="$2"
    addr=""
    iface=""
    for name in "${wan}_6" "$wan"; do
        data="$(ubus call "network.interface.$name" status 2>/dev/null)" || continue
        up="$(printf '%s' "$data" | jq -r '.up // false' 2>/dev/null)"
        cand="$(printf '%s' "$data" | jq -r '.["ipv6-address"][0].address // empty' 2>/dev/null)"
        if [ "$up" = "true" ] && is_global_v6 "$cand"; then
            addr="$cand"
            iface="$name"
            break
        fi
    done
    if [ -z "$addr" ]; then
        cand="$(ip -6 addr show dev "$dev" scope global 2>/dev/null | awk '/inet6/ {print $2; exit}' | cut -d/ -f1)"
        if is_global_v6 "$cand"; then
            addr="$cand"
            iface="$wan (device)"
        fi
    fi
    if [ -n "$addr" ]; then
        printf '%s\t%s\n' "$addr" "$iface"
        return 0
    fi
    printf '\t%s\n' "$iface"
    return 1
}

list_records() {
    curl -sS --max-time 20 -G \
        -H "Authorization: Bearer $CF_Token" \
        --data-urlencode 'type=AAAA' \
        --data-urlencode "name=$RECORD" \
        --data-urlencode 'per_page=100' \
        "$API" > "$TMP" || return 1
    jq -e '.success == true' "$TMP" >/dev/null 2>&1 || return 1
    jq -c '.result // []' "$TMP"
}

api_write() {
    method="$1"
    url="$2"
    payload="$3"
    resp="$(curl -sS --max-time 20 -X "$method" \
        -H "Authorization: Bearer $CF_Token" \
        -H 'Content-Type: application/json' \
        --data "$payload" "$url" 2>/dev/null)" || return 1
    printf '%s' "$resp" | jq -e '.success == true' >/dev/null 2>&1 || {
        printf '%s' "$resp" | jq -c '.errors // .' 2>/dev/null >> "$LOG_FILE"
        return 1
    }
    printf '%s' "$resp"
}

records="$(list_records)" || {
    log "ERROR: Cloudflare record list failed"
    exit 1
}

entries='[]'
now="$(date '+%F %T')"

for spec in "Wan10086:pppoe-Wan10086" "Wan10010:pppoe-Wan10010" "Wan5G:usb0"; do
    wan="${spec%%:*}"
    dev="${spec#*:}"
    parsed="$(get_wan6 "$wan" "$dev" 2>/dev/null || true)"
    addr="${parsed%%	*}"
    iface="${parsed#*	}"
    comment="v6ddns:$wan"
    id="$(printf '%s' "$records" | jq -r --arg c "$comment" '.[]? | select(.comment == $c) | .id' 2>/dev/null | head -n 1)"
    current="$(printf '%s' "$records" | jq -r --arg c "$comment" '.[]? | select(.comment == $c) | .content' 2>/dev/null | head -n 1)"
    ttl="$(printf '%s' "$records" | jq -r --arg c "$comment" '.[]? | select(.comment == $c) | .ttl' 2>/dev/null | head -n 1)"
    proxied="$(printf '%s' "$records" | jq -r --arg c "$comment" '.[]? | select(.comment == $c) | .proxied' 2>/dev/null | head -n 1)"
    action="noop"
    state="ok"
    message=""

    if [ -n "$addr" ]; then
        if [ -z "$id" ]; then
            payload="$(jq -n --arg n "$RECORD" --arg a "$addr" --arg c "$comment" \
                '{type:"AAAA",name:$n,content:$a,ttl:60,proxied:false,comment:$c}')"
            if resp="$(api_write POST "$API" "$payload")"; then
                action="created"
                id="$(printf '%s' "$resp" | jq -r '.result.id // empty')"
                log "$wan -> $addr ($id) created"
            else
                action="error"
                state="error"
                log "$wan -> $addr create failed"
            fi
        elif [ "$current" != "$addr" ] || [ "$ttl" != "60" ] || [ "$proxied" != "false" ]; then
            payload="$(jq -n --arg n "$RECORD" --arg a "$addr" --arg c "$comment" \
                '{type:"AAAA",name:$n,content:$a,ttl:60,proxied:false,comment:$c}')"
            if api_write PUT "$API/$id" "$payload" >/dev/null; then
                action="updated"
                log "$wan -> $addr ($id) updated"
            else
                action="error"
                state="error"
                log "$wan -> $addr update failed"
            fi
        fi
    else
        if [ -n "$id" ]; then
            if api_write DELETE "$API/$id" '{}' >/dev/null; then
                action="deleted"
                state="no-ipv6"
                log "$wan no IPv6; removed AAAA ($id)"
            else
                action="error"
                state="error"
                log "$wan no IPv6; AAAA delete failed"
            fi
        else
            state="no-ipv6"
        fi
    fi

    item="$(jq -n --arg name "$wan" --arg iface "$iface" --arg ipv6 "$addr" \
        --arg state "$state" --arg action "$action" --arg id "$id" \
        '{name:$name,interface:$iface,ipv6:$ipv6,state:$state,action:$action,record_id:$id}')"
    entries="$(printf '%s' "$entries" | jq --argjson item "$item" '. + [$item]')"
done

jq -n --arg updated "$now" --arg record "$RECORD" --argjson wans "$entries" \
    '{updated:$updated,record:$record,ttl:60,wans:$wans}' > "$STATUS_FILE.tmp" \
    && mv "$STATUS_FILE.tmp" "$STATUS_FILE" \
    && chmod 644 "$STATUS_FILE"
