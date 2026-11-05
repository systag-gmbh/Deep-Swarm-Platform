#!/bin/sh
set -e
# Docker creates missing bind-mount dirs as root, node could not write there.
if [ "$(stat -c %u /data)" != "1000" ]; then
  chown -R node:node /data
fi
# setpriv keeps root's env; Chromium aborts with SIGTRAP when HOME is not writable.
export HOME=/home/node USER=node
exec setpriv --reuid=node --regid=node --init-groups "$@"
