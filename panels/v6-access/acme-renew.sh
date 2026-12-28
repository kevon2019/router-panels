#!/bin/sh
# Renew *.v6.example.com if needed; acme.sh invokes reload-proxy.sh after install.
set -a
. /mnt/data/v6-access/cloudflare.env
set +a
exec sh /mnt/data/v6-access/acme.sh \
  --home /mnt/data/v6-access/acme \
  --config-home /mnt/data/v6-access/acme-config \
  --cert-home /mnt/data/v6-access/acme-certs \
  --cron
