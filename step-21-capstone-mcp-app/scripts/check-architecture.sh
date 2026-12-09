#!/usr/bin/env bash
# Checks the boundaries in ARCHITECTURE.md by searching the source. Run it from
# the step folder (npm run check:architecture); CI runs it on every push.
#
# Each rule names a pattern and the only files allowed to contain it. A match
# anywhere else fails the check, naming the rule, the file and the line.
#
# What it cannot catch: anything a text search cannot see. A rule broken
# through an alias or a re-export (importing the driver through another
# module, building "org:" + id by concatenation, reading a secret through a
# computed property), code that does the right thing in the wrong order, and
# any boundary between modules that is about behaviour rather than names.
# Row-level security, the cross-tenant tests and code review cover those.
set -uo pipefail

cd "$(dirname "$0")/.." || exit 2
SRC=src
for dir in "$SRC" "$SRC/tenant" "$SRC/sales" "$SRC/state" "$SRC/security"; do
  if [ ! -d "$dir" ]; then
    echo "check-architecture: folder $dir is missing, so the rules cannot be checked" >&2
    exit 2
  fi
done

failures=0

# rule <name> <extended regex> <allowed file regex> [file glob]
rule() {
  local name="$1" pattern="$2" allowed="$3" include="${4:-*.ts}"
  local matches status
  matches=$(grep -rnE --include="$include" --exclude=widgets.generated.ts -- "$pattern" "$SRC")
  status=$?
  if [ "$status" -gt 1 ]; then
    echo "check-architecture: the search for rule \"$name\" failed (grep exit $status)" >&2
    exit 2
  fi
  [ "$status" -eq 1 ] && return 0
  while IFS= read -r line; do
    local file="${line%%:*}"
    local code="${line#*:*:}"
    # Comments may name a rule's pattern; only code counts.
    if [[ "$code" =~ ^[[:space:]]*(\*|//|/\*) ]]; then continue; fi
    if ! [[ "$file" =~ $allowed ]]; then
      echo "FAIL [$name] $line"
      failures=$((failures + 1))
    fi
  done <<< "$matches"
}

# 1. Only the database module imports the Postgres driver.
rule "driver import" "from ['\"](pg|@neondatabase/serverless|postgres)['\"]" "^src/(sales/db|db/client)\.ts$"
# 2. Only the database module opens a transaction or sets the tenant.
rule "transaction and tenant setting" "BEGIN|set_config|app\.tenant_id" "^src/(sales/db|db/client)\.ts$"
# 3. Only the database module and the tenant router create a connection.
rule "connections" "new Client\(|forTenant\(" "^src/(sales/db|db/client|tenant/router)\.ts$"
# 4. Only the tenant router reads Hyperdrive connection strings.
rule "connection strings" "\.connectionString" "^src/(sales/db|db/client|tenant/router)\.ts$"
# 5. Durable Object names come only from the tenant helper, through the stub module.
rule "Durable Object names" "idFromName\(" "^src/state/stub\.ts$"
# 6. Keys and names that start with the company are built only by the tenant helpers.
rule "tenant keys" '`org:|"org:|'"'"'org:' "^src/tenant/context\.ts$"
# 7. Secrets are read from env only in the Worker's entry module.
rule "secrets" "env\.(BETTER_AUTH_SECRET|CONFIRMATION_SECRET|STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET)" "^src/index\.ts$"
# 8. No tool, task or event method takes a company or user ID as input.
rule "no tenant IDs in tool input" "\b(orgId|userId|org_id|user_id|organizationId)\s*:\s*z\." "^src/(auth/identity|imports/imports|reports/reports|purchasing/approval|security/audit)\.ts$"
# 9. Outbound HTTP only through the files built for it.
rule "outbound fetch" "(await|=>|=|return|\() *fetch\(" "^src/(events/webhook|auth/cimd-fetch|search/embed|auth/pages|billing/stripe)\.ts$"

if [ "$failures" -gt 0 ]; then
  echo "check-architecture: $failures rule violation(s). See ARCHITECTURE.md."
  exit 1
fi
echo "check-architecture: all 9 rules hold."
