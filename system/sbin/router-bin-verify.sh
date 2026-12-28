#!/bin/sh
# =============================================================================
# router-bin-verify.sh — 校验 .bin / parts /（可选）payload
# 用法: router-bin-verify.sh <id|dir|file.bin> [--quick|--full]
#   默认: 校验 .bin + parts + manifest/opaque（快）
#   --quick: 只校验 .bin
#   --full: 额外校验 payload.tar（1.7G，较慢）
# 输出 JSON: {"ok":true,...} 或 {"ok":false,"error":"..."}
# =============================================================================
set -u
ROOT=/mnt/data/router-backup/bin
TOOLS=$ROOT/tools
MODE=normal
case "${2:-}" in
	--quick) MODE=quick ;;
	--full) MODE=full ;;
	'') ;;
	*) echo '{"ok":false,"error":"invalid option"}'; exit 2 ;;
esac

IN="${1:-}"
[ -n "$IN" ] || { echo '{"ok":false,"error":"missing id"}'; exit 1; }

DIR=""
BIN=""
if [ -d "$IN" ]; then
	DIR="$IN"
elif [ -f "$IN" ]; then
	DIR=$(dirname "$IN")
	BIN="$IN"
else
	DIR="$ROOT/$IN"
fi
[ -d "$DIR" ] || { echo '{"ok":false,"error":"not found"}'; exit 1; }
if [ -z "$BIN" ]; then
	BIN=$(ls -1 "$DIR"/*.bin 2>/dev/null | head -1)
fi
[ -f "$BIN" ] || { echo '{"ok":false,"error":"bin not found"}'; exit 1; }

if ! lua "$TOOLS/ubi-check.lua" "$BIN" >/tmp/rbin-verify.out 2>&1; then
	ERR=$(tail -1 /tmp/rbin-verify.out | sed 's/"/\\"/g')
	echo "{\"ok\":false,\"error\":\"ubi-check failed: $ERR\",\"log\":\"/tmp/rbin-verify.out\"}"
	exit 1
fi

check_one() {
	f="$1"
	[ -f "$DIR/$f" ] || return 1
	EXP=$(awk -v f="$f" '$2 == f { print $1; exit }' "$DIR/SHA256SUMS" 2>/dev/null)
	[ -n "$EXP" ] || return 1
	ACT=$(sha256sum "$DIR/$f" | awk '{print $1}')
	[ "$EXP" = "$ACT" ] || return 1
	return 0
}

if [ -f "$DIR/SHA256SUMS" ]; then
	check_one "$(basename "$BIN")" || { echo '{"ok":false,"error":"bin sha256 mismatch"}'; exit 1; }
	if [ "$MODE" != "quick" ]; then
		for f in parts/kernel.bin parts/rootfs.bin parts/rootfs_data.ubifs manifest.json opaque.list; do
			[ -f "$DIR/$f" ] || continue
			check_one "$f" || { echo "{\"ok\":false,\"error\":\"sha256 mismatch: $f\"}"; exit 1; }
		done
	fi
	if [ "$MODE" = "full" ]; then
		for f in payload.tar payload.tar.gz; do
			[ -f "$DIR/$f" ] || continue
			check_one "$f" || { echo "{\"ok\":false,\"error\":\"sha256 mismatch: $f\"}"; exit 1; }
		done
	fi
fi

SIZE=$(stat -c %s "$BIN" 2>/dev/null)
SHA=$(sha256sum "$BIN" | awk '{print $1}')
ID=$(basename "$DIR")
echo "{\"ok\":true,\"id\":\"$ID\",\"bin\":\"$BIN\",\"size\":$SIZE,\"sha256\":\"$SHA\"}"
exit 0
