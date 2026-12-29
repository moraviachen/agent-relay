#!/bin/sh
# Container entrypoint for the relay: give the data folder to the `node`
# user, then drop root and run the command (see Dockerfile).
set -eu
data="${RELAY_DATA_DIR:-/data}"
if [ "$(id -u)" = "0" ]; then
  mkdir -p "$data"
  chown node:node "$data"
  exec setpriv --reuid=node --regid=node --init-groups "$@"
fi
exec "$@"
