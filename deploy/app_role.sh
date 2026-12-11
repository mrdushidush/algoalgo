#!/bin/sh
# On the box, as root: the app's own database role and env file. Safe to
# re-run (it keeps adx_app's password once app.env has it).
#
#   sh /opt/adx/src/deploy/app_role.sh
#
# - creates adx_app (no superuser) and hands it the app's objects
#   (deploy/db/app_role.sql);
# - writes /opt/adx/app.env (600): the ADX_* lines of .env, with ADX_DSN
#   logging in as adx_app.
# The password is made here and reaches psql on stdin only: never in a
# command line (ps shows those) or the output.
set -e
cd /opt/adx
DB=${ADX_DB_CONTAINER:-adx-db-1}
rest=$(sed -n 's/^ADX_DSN=[a-z]*:\/\/[^@]*@//p' .env)
[ -n "$rest" ] || { echo "no ADX_DSN in /opt/adx/.env" >&2; exit 1; }
umask 077
pw=$(sed -n 's/^ADX_DSN=postgresql:\/\/adx_app:\([0-9a-f]*\)@.*/\1/p' app.env 2>/dev/null || true)
[ -n "$pw" ] || pw=$(openssl rand -hex 24)
log=$(mktemp)
trap 'rm -f "$log"' EXIT
if ! {
    printf '%s\n' "DO \$\$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'adx_app') THEN CREATE ROLE adx_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT; END IF; END \$\$;"
    printf "ALTER ROLE adx_app PASSWORD '%s';\n" "$pw"
    printf '%s\n' "SET adx.app_role = 'adx_app';"
    cat src/deploy/db/app_role.sql
} | docker exec -i "$DB" psql -U adx -d adx -v ON_ERROR_STOP=1 -q > "$log" 2>&1; then
    grep -v PASSWORD "$log" >&2   # psql's LINE context would show it
    echo "app_role.sql failed: app.env left as it was" >&2
    exit 1
fi
grep -c " -> adx_app$" "$log" | sed 's/^/owner changes: /'
{
    grep '^ADX_' .env | grep -v '^ADX_DSN='
    printf 'ADX_DSN=postgresql://adx_app:%s@%s\n' "$pw" "$rest"
} > app.env.new
chmod 600 app.env.new
mv app.env.new app.env
echo "adx_app: $(docker exec "$DB" psql -U adx -d adx -Atc "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r','p','v','m') and pg_get_userbyid(c.relowner) = 'adx_app'") objects in public; app.env: $(cut -d= -f1 app.env | tr '\n' ' ')"
