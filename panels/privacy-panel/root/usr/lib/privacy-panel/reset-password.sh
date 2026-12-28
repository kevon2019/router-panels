#!/bin/sh
# Reset the panel password. Run from an SSH session as root.

PATH=/usr/sbin:/usr/bin:/sbin:/bin
. /usr/lib/privacy-panel/common.sh

[ "$(id -u)" = "0" ] || { echo "请使用 root 运行" >&2; exit 1; }
pw=$(openssl rand -hex 10) || exit 1
set_password "$pw" || exit 1
rm -f "$PP_SESSIONS"/* 2>/dev/null
printf '新的面板密码: %s\n' "$pw"
