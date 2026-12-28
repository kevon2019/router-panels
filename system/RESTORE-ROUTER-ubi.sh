#!/bin/sh
# 内部 UBI 小救援：sda2 未挂载时只能恢复配置；sda2 挂载后会用全量 overlay。
BASE=$(cd "$(dirname "$0")" 2>/dev/null && pwd)
if [ -f /mnt/data/router-backup/LATEST ]; then
	DIR=$(cat /mnt/data/router-backup/LATEST)
	[ -d "$DIR" ] && exec "$DIR/restore-router.sh" "$@"
fi
exec "$BASE/restore-router.sh" --config-only "$@"
