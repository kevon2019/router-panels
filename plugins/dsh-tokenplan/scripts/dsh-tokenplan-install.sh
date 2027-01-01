#!/bin/sh
# Register or remove the dsh-tokenplan plugin in an existing DSH profile.
#
# Used by the OpenWrt ipk/apk post-install and pre-delete scripts, and can be
# run manually. Override the defaults with DSH_TOKENPLAN_SOURCE, DSH_BIN,
# DSH_HOME, DSH_TOKENPLAN_PROFILE or DSH_PROFILE.
set -u

SOURCE="${DSH_TOKENPLAN_SOURCE:-/usr/share/router-panels/dsh-tokenplan/source}"
DSH_BIN="${DSH_BIN:-/mnt/apps/dsh/global/bin/dsh}"
DSH_HOME="${DSH_HOME:-${HOME:-/root}/.dsh}"
PROFILE="${DSH_TOKENPLAN_PROFILE:-${DSH_PROFILE:-web}}"
PACKAGE="@local/dsh-tokenplan"
PROFILE_MANIFEST="$DSH_HOME/profiles/$PROFILE/package.json"

export DSH_HOME
# Package maintainer scripts do not inherit the interactive shell's PATH.
PATH="/mnt/apps/dsh/bin:/mnt/apps/dsh/global/bin:${PATH:-/usr/sbin:/usr/bin:/sbin:/bin}"
export PATH

# QWRT's 5.4 kernel does not implement madvise(2); the DSH Web launcher uses
# this shim, --jitless, and the fetch polyfill for the same reason.  The CLI
# imported here must use the same runtime settings when it is run outside
# dsh-web (for example from an opkg/apk maintainer script).
if [ -f /mnt/apps/dsh/libmadvfix.so ]; then
	case ":${LD_PRELOAD:-}:" in
		*:/mnt/apps/dsh/libmadvfix.so:*) ;;
		*) LD_PRELOAD="/mnt/apps/dsh/libmadvfix.so${LD_PRELOAD:+:$LD_PRELOAD}" ;;
	esac
	export LD_PRELOAD
fi
case " ${NODE_OPTIONS:-} " in
	*" --jitless "*) ;;
	*) NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--jitless" ;;
esac
if [ -f /mnt/apps/dsh/fetch-https-polyfill.cjs ]; then
	case "$NODE_OPTIONS" in
		*"/mnt/apps/dsh/fetch-https-polyfill.cjs"*) ;;
		*) NODE_OPTIONS="$NODE_OPTIONS --require /mnt/apps/dsh/fetch-https-polyfill.cjs" ;;
	esac
fi
export NODE_OPTIONS

usage() {
	cat <<'EOF'
Usage: dsh-tokenplan-install [install|remove|status]

Environment:
  DSH_HOME              DSH home directory (default: $HOME/.dsh)
  DSH_TOKENPLAN_PROFILE target profile (default: $DSH_PROFILE or web)
  DSH_BIN               DSH CLI path (default: /mnt/apps/dsh/global/bin/dsh)
  DSH_TOKENPLAN_SOURCE  plugin source directory
EOF
}

action="${1:-install}"

case "$action" in
	install)
		if [ ! -f "$SOURCE/package.json" ]; then
			echo "dsh-tokenplan: plugin source not found at $SOURCE" >&2
			exit 1
		fi
		if [ ! -x "$DSH_BIN" ]; then
			echo "dsh-tokenplan: DSH CLI not found at $DSH_BIN; plugin files remain at $SOURCE" >&2
			exit 0
		fi
		if [ ! -f "$PROFILE_MANIFEST" ]; then
			echo "dsh-tokenplan: DSH profile '$PROFILE' not found at $DSH_HOME/profiles/$PROFILE" >&2
			echo "dsh-tokenplan: start DSH once, then run: DSH_TOKENPLAN_PROFILE=$PROFILE dsh-tokenplan-install install" >&2
			exit 0
		fi
		if "$DSH_BIN" plugin --profile "$PROFILE" add "$SOURCE"; then
			if grep -q '"@local/dsh-tokenplan"' "$PROFILE_MANIFEST"; then
				echo "dsh-tokenplan: registered in DSH profile '$PROFILE'"
				echo "dsh-tokenplan: refresh the DSH Web page; if the page is not listed, restart dsh-web."
				exit 0
			fi
			echo "dsh-tokenplan: DSH command completed but the profile was not updated" >&2
			exit 1
		fi
		echo "dsh-tokenplan: DSH plugin registration failed; run 'dsh-tokenplan-install install' manually." >&2
		exit 1
		;;
	remove|uninstall)
		if [ ! -x "$DSH_BIN" ] || [ ! -f "$PROFILE_MANIFEST" ]; then
			exit 0
		fi
		if ! grep -q '"@local/dsh-tokenplan"' "$PROFILE_MANIFEST"; then
			exit 0
		fi
		if "$DSH_BIN" plugin --profile "$PROFILE" remove "$PACKAGE"; then
			echo "dsh-tokenplan: removed from DSH profile '$PROFILE'"
			exit 0
		fi
		echo "dsh-tokenplan: failed to remove the plugin from profile '$PROFILE'; remove it from DSH Plugins." >&2
		exit 0
		;;
	status)
		echo "profile=$PROFILE"
		echo "profile_manifest=$PROFILE_MANIFEST"
		echo "source=$SOURCE"
		echo "dsh_bin=$DSH_BIN"
		if [ -f "$PROFILE_MANIFEST" ] && grep -q '"@local/dsh-tokenplan"' "$PROFILE_MANIFEST"; then
			echo "installed=true"
		else
			echo "installed=false"
		fi
		;;
	help|-h|--help)
		usage
		;;
	*)
		usage >&2
		exit 2
		;;
esac
