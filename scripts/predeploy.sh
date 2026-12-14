#!/usr/bin/env bash
# predeploy.sh — verify the deploy target before SSH-ing.
#
# Usage:
#   ./scripts/predeploy.sh
#
# Exits 0 if the api domain still resolves to the expected VPS,
# exits 1 (with a loud diff) if not. Intended to be the first thing any
# deploy playbook (human or agent) runs.
#
# History: a 2026-05-09 deploy went to the wrong VPS (.12 instead of .14)
# because cached docs and agent recon both quoted the stale IP. This
# script is the cheap, dumb, always-correct check that prevents recurrence.

set -euo pipefail

EXPECTED_API_HOST="api.coherencedaddy.com"
EXPECTED_API_IP="31.220.61.14"
EXPECTED_VPS_LABEL="VPS4 (team-dashboard backend)"

actual=$(dig +short "$EXPECTED_API_HOST" | head -1)

if [ -z "$actual" ]; then
  echo "❌ predeploy: dig returned empty for $EXPECTED_API_HOST"
  echo "   Network issue or DNS misconfigured. Stop and investigate."
  exit 1
fi

if [ "$actual" != "$EXPECTED_API_IP" ]; then
  echo "❌ predeploy: $EXPECTED_API_HOST resolves to $actual"
  echo "   Expected: $EXPECTED_API_IP ($EXPECTED_VPS_LABEL)"
  echo ""
  echo "   This means infra has moved. STOP. Do NOT deploy by"
  echo "   muscle memory. Update docs/deploy/vps-cheat-sheet.md and"
  echo "   docs/deploy/production.md before continuing."
  exit 1
fi

echo "✅ predeploy: $EXPECTED_API_HOST → $actual ($EXPECTED_VPS_LABEL)"

# Run migrations against the configured DATABASE_URL before shipping a new
# image. This is the belt half of the belt+suspenders fix from 2026-05-17:
# migration 0116 shipped in code but never applied because the running
# container was reused on `docker compose up -d` and the boot-time
# auto-apply gate (PAPERCLIP_MIGRATION_AUTO_APPLY) wasn't set in VPS4's env.
# See docs/handoffs/2026-05-17-migration-0116-diagnosis.md.
#
# `pnpm db:migrate` is idempotent — no-op when nothing is pending.
#
# 2026-10-08: with DATABASE_URL unset, `pnpm db:migrate` silently falls back
# to a local embedded Postgres (port 54329) and its failure looks like a prod
# migration failure. Refuse to run without DATABASE_URL, and refuse an
# embedded-postgres target even if something else selected it.
echo ""
if [ -z "${DATABASE_URL:-}" ]; then
  echo "❌ predeploy: DATABASE_URL is empty — refusing to run migrations"
  echo "   Without it, pnpm db:migrate migrates a LOCAL embedded Postgres, not production."
  echo "   Set it from .env without eval (the URL contains '&') and without printing it:"
  echo ""
  echo "     v=\$(grep -E '^DATABASE_URL=' .env | head -1 | cut -d= -f2-); export DATABASE_URL=\"\$v\""
  echo ""
  exit 1
fi

# 2026-11 (plan docs/plans/2026-10-15-move-database-neon-to-vps4.md, branch docs/db-move-neon-to-vps4): production's database moved from Neon to
# Postgres on VPS4. A Neon URL now names the retired copy, so migrating it would leave production untouched while
# saying "done". Refuse it. VPS4's database listens on its loopback only: reach it through an SSH tunnel.
# Host names are case-insensitive, so compare in lower case (an upper-case Neon host got past this until 2026-12-13).
db_url_lower=$(printf '%s' "$DATABASE_URL" | tr '[:upper:]' '[:lower:]')
case "$db_url_lower" in
  *neon.tech*)
    echo "❌ predeploy: DATABASE_URL points at Neon, which is no longer production"
    echo "   Production's database is on $EXPECTED_VPS_LABEL. Open a tunnel and point DATABASE_URL at it:"
    echo ""
    echo "     ssh -fN -L 15432:127.0.0.1:5432 root@$EXPECTED_API_IP"
    echo "     export DATABASE_URL=\"postgres://td_app:<password: /opt/team-dashboard/db/secrets/td_app on VPS4>@127.0.0.1:15432/teamdashboard\""
    echo ""
    exit 1;;
esac

echo "→ predeploy: applying pending migrations against \$DATABASE_URL"
migrate_log=$(mktemp)
trap 'rm -f "$migrate_log"' EXIT
if pnpm db:migrate 2>&1 | tee "$migrate_log"; then
  if grep -q "via embedded-postgres" "$migrate_log"; then
    echo "❌ predeploy: migrations ran against a local embedded Postgres, not DATABASE_URL"
    echo "   Production was NOT migrated. Check DATABASE_URL and re-run."
    exit 1
  fi
  echo "✅ predeploy: migrations up to date"
else
  echo "❌ predeploy: migrations failed — aborting deploy"
  echo "   Investigate the migration error above before SSHing to the VPS."
  echo "   Do NOT bypass by running docker compose up directly — the image"
  echo "   will boot against a stale schema."
  exit 1
fi

echo ""
echo "   Safe to deploy. Recommended next step (docs/deploy/production.md, \"Updating the Backend\"):"
echo "   fast-forward to origin/master, check HEAD is the commit you mean to ship, keep a rollback tag,"
echo "   rebuild the server only:"
echo ""
echo "     ssh root@$actual 'cd /opt/team-dashboard/repo && git fetch -q origin master && git merge --ff-only origin/master && git rev-parse HEAD'"
echo "     # stop unless that printed the sha you mean to ship, then:"
echo "     ssh root@$actual 'docker tag team-dashboard:local team-dashboard:pre-<PR>-<UTC yyyymmdd> && cd /opt/team-dashboard && docker compose up -d --build --no-deps server && docker image prune -f && docker container prune -f && docker builder prune -f'"
echo ""
echo "   --no-deps server leaves the db service alone. The prune tail is part of"
echo "   the command on purpose — production.md says to run it after every build,"
echo "   and omitting it leaves dangling images + build cache until the Sunday"
echo "   3am cron sweeps them."
echo ""
