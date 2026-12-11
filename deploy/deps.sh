#!/bin/sh
# The `deps` service: installs deploy/requirements.lock into the `deps`
# volume (mounted read-only by the app), then exits. Every file is checked
# against the lock's hashes and only wheels are taken, so nothing a package
# ships runs at install time. Skipped when the lock hasn't changed.
#
# Regenerate the lock after changing pyproject.toml (locally, with uv):
#   uv pip compile pyproject.toml --python-version 3.14 \
#       --python-platform x86_64-manylinux_2_28 --generate-hashes --no-header \
#       -o deploy/requirements.lock
set -e
stamp=/venv/.lock.sha256
want=$(sha256sum /src/deploy/requirements.lock | cut -d' ' -f1)
if [ -x /venv/bin/python ] && [ "$(cat "$stamp" 2>/dev/null)" = "$want" ]; then
    echo "dependencies: up to date"
    exit 0
fi
echo "dependencies: installing the lock into /venv"
# From scratch: nothing from an earlier install stays.
find /venv -mindepth 1 -delete
python -m venv /venv
/venv/bin/pip install --quiet --no-cache-dir --disable-pip-version-check \
    --require-hashes --only-binary=:all: --no-deps -r /src/deploy/requirements.lock
echo "$want" > "$stamp"
echo "dependencies: installed"
