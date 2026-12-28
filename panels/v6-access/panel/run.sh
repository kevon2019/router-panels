#!/bin/sh
export PATH=/mnt/apps/dsh/bin:/mnt/apps/musl/bin:$PATH
export LD_PRELOAD=/mnt/apps/dsh/libmadvfix.so
unset NODE_OPTIONS
exec /mnt/apps/dsh/bin/node --max-old-space-size=128 /mnt/data/v6-access/panel/server.js
