#!/bin/sh
# Run one privacy AI job (quarterly rules or semiannual database review).
# Scheduled calls come from ai-check.sh; the panel's "run now" button also
# calls this script.  One job at a time; the worker itself also uses the
# cross-process AI prompt lock so it can never overlap the Smart Proxy AI.
PATH=/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
. /usr/lib/privacy-panel/common.sh

mode="${1:-}"
manual="${2:-}"
case "$mode" in
	quarterly|semiannual) ;;
	*) echo "usage: $0 quarterly|semiannual [manual]" >&2; exit 2 ;;
esac

mkdir -p "$PP_AI_DIR" "$PP_AI_REPORTS" 2>/dev/null || exit 1

exec 9>"$PP_AI_LOCK" 2>/dev/null || exit 1
flock -n 9 || {
	echo "$(date '+%F %T') skip: privacy AI job already running"
	exit 0
}

export PATH=/mnt/apps/dsh/bin:/mnt/apps/musl/bin:/usr/sbin:/usr/bin:/sbin:/bin
export LD_PRELOAD=/mnt/apps/dsh/libmadvfix.so
export TZ=Asia/Shanghai
export HOME=/
export SPLM_AI_WORK_DIR=/tmp/privacy-ai-work
export SPLM_AI_DSH_HOME=/tmp/privacy-ai-work/dsh-home
export SPLM_AI_LOCK_FILE=/tmp/splm-ai-run.lock
export SPLM_AI_NICE=10
export SPLM_AI_OOM_SCORE_ADJ=500

# Keep the worker's own Node heap small; the DSH child is spawned with its own
# limits by lib/ai-search.mjs.
exec /mnt/apps/dsh/bin/node \
	--jitless --no-memory-reducer --no-concurrent-marking --no-concurrent-sweeping \
	--max-old-space-size=128 \
	/usr/lib/privacy-panel/ai-worker.mjs "$mode" "$manual"
