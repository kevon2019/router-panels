#!/bin/sh
# AI 工作台（独立轻量 AI 面板）foreground runner for procd.
APP=/mnt/data/ai-panel
LOG="$APP/log/server.log"

mkdir -p "$APP/log" "$APP/data" "$APP/workspace"
if [ -f "$LOG" ] && [ "$(wc -c < "$LOG")" -gt 4194304 ]; then
	tail -c 2097152 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
fi

export PATH="$APP/runtime:/mnt/apps/musl/bin:/usr/sbin:/usr/bin:/sbin:/bin"
export AI_PANEL_HOME="$APP"
export LD_PRELOAD="$APP/runtime/libmadvfix.so"
unset NODE_OPTIONS

exec "$APP/runtime/node" \
	--jitless \
	--max-old-space-size=128 \
	--require "$APP/runtime/fetch-https-polyfill.cjs" \
	"$APP/server.js" >> "$LOG" 2>&1
