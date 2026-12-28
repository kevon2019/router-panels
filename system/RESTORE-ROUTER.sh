#!/bin/sh
# 重置后：挂载 sda2 到 /mnt，然后执行 /mnt/RESTORE-ROUTER.sh --yes --reboot
BASE=$(cd "$(dirname "$0")" 2>/dev/null && pwd)/router-backup
[ -f "$BASE/LATEST" ] || { echo "找不到 $BASE/LATEST"; exit 1; }
DIR=$(cat "$BASE/LATEST")
[ -d "$DIR" ] || DIR="$BASE/$(basename "$DIR")"
[ -d "$DIR" ] || { echo "备份目录不存在: $DIR"; exit 1; }
exec "$DIR/restore-router.sh" "$@"
