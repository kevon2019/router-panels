#!/bin/sh
# Reload the IPv6 reverse proxy container after certificate renewal.
set -e
if docker ps --format '{{.Names}}' 2>/dev/null | grep -qx 'v6-proxy'; then
    docker exec v6-proxy nginx -t
    docker exec v6-proxy nginx -s reload
fi
