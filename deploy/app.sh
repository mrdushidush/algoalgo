#!/bin/sh
# The app container's entrypoint: runs `adx <args>` from the mounted source
# (/src, on PYTHONPATH) with the dependencies the `deps` service installed
# (deploy/deps.sh; /venv is read-only here). Refuses to start on a venv that
# doesn't match the lock, rather than run with the wrong packages.
set -e
want=$(sha256sum /src/deploy/requirements.lock | cut -d' ' -f1)
if [ "$(cat /venv/.lock.sha256 2>/dev/null)" != "$want" ]; then
    echo "/venv doesn't match deploy/requirements.lock: run the deps service first" >&2
    exit 1
fi
exec /venv/bin/python -m adx.cli "$@"
