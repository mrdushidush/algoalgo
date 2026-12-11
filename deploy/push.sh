#!/bin/sh
# Copy the working tree to the server (/opt/adx/src) and recreate the app.
#
#   sh deploy/push.sh            copy, then recreate the app container
#   sh deploy/push.sh --copy     copy only
#
# The server is ADX_VPS (an ssh destination such as root@203.0.113.9), from
# the environment or from deploy/local.env, which is gitignored.
#
# Ships git's tracked and new files (not .gitignored ones, not web/), so
# uncommitted work runs too. The app reads blocks from Nodely; the database
# keeps its data across pushes.
set -e
cd "$(dirname "$0")/.."
if [ -f deploy/local.env ]; then . ./deploy/local.env; fi
HOST=${ADX_VPS:?set ADX_VPS, e.g. root@203.0.113.9, here or in deploy/local.env}
git ls-files -co --exclude-standard | grep -v '^web/' | tar -cf - -T - | ssh "$HOST" '
    set -e
    cd /opt/adx
    rm -rf src.new && mkdir -m 700 src.new && tar -xf - -C src.new --no-same-owner
    # Readable by the containers user (10001), writable by root only.
    chown -R root:10001 src.new && chmod -R u=rwX,g=rX,o= src.new
    cp src.new/deploy/compose.yaml compose.yaml
    rm -rf src.old; if [ -d src ]; then mv src src.old; fi; mv src.new src; rm -rf src.old
    echo "copied $(find src -type f | wc -l) files"'
if [ "$1" != "--copy" ]; then
    ssh "$HOST" 'cd /opt/adx && docker compose up -d --force-recreate app 2>&1 | tail -1'
fi
