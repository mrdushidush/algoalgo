#!/bin/sh
# Publish the page on the server: build it as static files for https://SITE,
# swap them in under /opt/adx/www/site, write the Caddy site for SITE, and
# reload the Caddy that serves it (deploy/README.md, "Public site").
#
#   sh deploy/push-web.sh SITE              e.g. sh deploy/push-web.sh dex.example.algo.xyz
#   sh deploy/push-web.sh SITE --no-build   publish web/out as last built
#
# ADX_VPS (ssh destination) and ADX_CADDY (the Caddy container's name) come
# from the environment or from deploy/local.env, which is gitignored.
set -e
SITE=${1:?usage: sh deploy/push-web.sh SITE [--no-build]}
case "$SITE" in
    *[!a-z0-9.-]* | .* | *..* | *.) echo "not a host name: $SITE" >&2; exit 1 ;;
esac
cd "$(dirname "$0")/.."
if [ -f deploy/local.env ]; then . ./deploy/local.env; fi
HOST=${ADX_VPS:?set ADX_VPS, e.g. root@203.0.113.9, here or in deploy/local.env}
CADDY=${ADX_CADDY:?set ADX_CADDY, the edge Caddy container, here or in deploy/local.env}

# The donation address is pinned at build time (web/.env.production, which
# next build reads): the page shows the server's only if it is this one.
PIN=$(sed -n 's/^NEXT_PUBLIC_DONATION_ADDRESS=//p' web/.env.production 2>/dev/null | tr -d '\r')
if [ -n "$PIN" ] && ! echo "$PIN" | grep -Eq '^[A-Z2-7]{58}$'; then
    echo "web/.env.production: NEXT_PUBLIC_DONATION_ADDRESS is not 58 base32 characters" >&2; exit 1
fi
[ -n "$PIN" ] || echo "note: no donation address pinned (web/.env.production): no Support button"

if [ "$2" != "--no-build" ]; then
    # The API is the site itself (Caddy proxies /v1), fixed at build time.
    (cd web && rm -rf out && ADX_EXPORT=1 NEXT_PUBLIC_SITE_URL="https://$SITE" \
        NEXT_PUBLIC_API_URL="https://$SITE" npx next build > /dev/null)
fi
# A Windows build writes the link prefetch files into folders the browser
# never asks for (web/scripts/flat-segments.mjs); a no-op once they're flat.
(cd web && node scripts/flat-segments.mjs out)
# Share cards carry the site's absolute URL: a build for another site would
# point them elsewhere.
grep -q "https://$SITE/" web/out/index.html || { echo "web/out was not built for $SITE" >&2; exit 1; }

# The pages: unpacked into releases/<time>, then `site` (a relative symlink,
# so it resolves inside Caddy's mount of /opt/adx/www) is pointed at them in
# one rename: no request ever finds no site. The last 3 releases are kept.
tar -cf - -C web/out . | ssh "$HOST" '
    set -e
    mkdir -p -m 755 /opt/adx/www/releases
    cd /opt/adx/www
    rel=releases/$(date -u +%Y%m%d-%H%M%S)
    rm -rf "$rel" && mkdir -m 755 "$rel" && tar -xf - -C "$rel" --no-same-owner
    chmod -R a+rX "$rel"
    # Once: the old plain directory becomes a release (a moment with no site).
    if [ -d site ] && [ ! -L site ]; then mv site releases/00000000-000000; ln -s releases/00000000-000000 site; fi
    ln -sfn "$rel" site.new && mv -T site.new site
    ls -1d releases/* | head -n -3 | while read -r old; do rm -rf "$old"; done
    echo "pages: $(find -L site -type f | wc -l) files ($rel)"'

# The Caddy config: validated in the running Caddy before it reloads; a bad
# one is put back as it was.
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT
cp deploy/caddy/edge.Caddyfile "$STAGE/edge.Caddyfile"
sed "s/__HOST__/$SITE/g" deploy/caddy/site.caddy > "$STAGE/dex.caddy"
tar -cf - -C "$STAGE" edge.Caddyfile dex.caddy | ssh "$HOST" "
    set -e
    mkdir -p -m 755 /opt/adx/caddy/sites
    cd /opt/adx/caddy
    rm -rf in && mkdir in && tar -xf - -C in --no-same-owner
    rm -rf prev && mkdir prev
    [ -f edge.Caddyfile ] && cp edge.Caddyfile prev/ || true
    [ -f sites/dex.caddy ] && cp sites/dex.caddy prev/ || true
    install -m 644 in/edge.Caddyfile edge.Caddyfile
    install -m 644 in/dex.caddy sites/dex.caddy
    rm -rf in
    if docker exec $CADDY caddy validate --config /etc/caddy/adx/edge.Caddyfile --adapter caddyfile > validate.log 2>&1; then
        docker exec $CADDY caddy reload --config /etc/caddy/adx/edge.Caddyfile --adapter caddyfile
        echo 'caddy: reloaded with https://$SITE'
    else
        tail -5 validate.log
        [ -f prev/edge.Caddyfile ] && cp prev/edge.Caddyfile edge.Caddyfile || true
        if [ -f prev/dex.caddy ]; then cp prev/dex.caddy sites/dex.caddy; else rm -f sites/dex.caddy; fi
        echo 'caddy: config refused, the old one is back' >&2
        exit 1
    fi"
