#!/usr/bin/env bash
#
# Pre-flight checks.
#
#   bash scripts/pre-flight.sh           Deployment gate: run before rolling out a release
#   bash scripts/pre-flight.sh --local   Developer check: install, build and test before pushing
#
# The deployment gate only reads; it never changes the database or Redis. It runs
# every check, then reports all failures together:
#   1. required environment variables are set and are not placeholders
#   2. free disk space
#   3. PostgreSQL is reachable, and pending destructive migrations are approved
#   4. Redis answers PING and has memory available
#   5. at least one Stellar Horizon node is reachable
#
# Exit codes:
#   0  all checks passed
#   1  at least one check failed; do not deploy
#   2  invalid usage or settings
#
# Settings (environment variables):
#   PREFLIGHT_REQUIRED_VARS         space-separated names, replaces the default list
#   PREFLIGHT_APPROVED_MIGRATIONS   comma-separated destructive migrations approved for this release
#   PREFLIGHT_MIN_DISK_MB           minimum free disk space in MB (default 1024)
#   PREFLIGHT_DISK_PATH             path whose filesystem is checked (default .)
#   PREFLIGHT_REDIS_MAX_MEMORY_PCT  Redis memory use at which the check fails (default 80)
#   PREFLIGHT_MIGRATIONS_DIR        migrations directory (default <repo>/migrations)
#   PREFLIGHT_TIMEOUT_SECONDS       timeout for each network call (default 10)
#   PSQL_BIN, REDIS_CLI_BIN, CURL_BIN   client binaries to use

set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

usage() {
  sed -n '3,/^$/p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

# ── Developer check ──────────────────────────────────────────────────────────

run_local_checks() {
  set -e
  cd "$ROOT_DIR"

  echo "🚀 Starting local pre-flight check..."
  echo "📦 Step 1: Synchronizing dependencies..."
  npm install || { echo "❌ npm install failed. Please check your package.json."; exit 1; }

  echo "🏗️ Step 2: Running build..."
  npm run build || { echo "❌ Build failed. Check for compilation errors."; exit 1; }

  echo "🧪 Step 3: Running unit tests..."
  npm test || { echo "❌ Tests failed. Fix the broken tests before pushing."; exit 1; }

  echo "🔍 Step 4: Verifying lockfile is in sync..."
  if ! git diff --exit-code package-lock.json > /dev/null; then
    echo "⚠️ package-lock.json is out of sync with package.json. Staging it now..."
    git add package-lock.json
  fi

  echo "✅ Local pre-flight check passed! You are ready to push."
}

# ── Deployment gate ──────────────────────────────────────────────────────────

# The last three have insecure defaults or fail only at request time, so the app
# would start without them.
DEFAULT_REQUIRED_VARS="DATABASE_URL REDIS_URL STELLAR_NETWORK STELLAR_HORIZON_URL STELLAR_ISSUER_SECRET JWT_SECRET DB_ENCRYPTION_KEY PII_MASTER_KEY"

# Matches the sample values in .env.example, k8s/ and src/config/env.ts
PLACEHOLDER_PATTERN='change[-_ ]?(me|this)|replace[-_ ]?(me|with|this)|your[-_]|placeholder|\.\.\.|^<.*>$|^s?x{3,}$|^(development|dev)-|^(todo|tbd|none|null|undefined|example|secret|password)$'

DESTRUCTIVE_PATTERN='\b(DROP[[:space:]]+(TABLE|COLUMN|SCHEMA|DATABASE|MATERIALIZED[[:space:]]+VIEW)|TRUNCATE|DELETE[[:space:]]+FROM)\b|\bALTER[[:space:]]+COLUMN[[:space:]]+[^[:space:]]+[[:space:]]+(SET[[:space:]]+DATA[[:space:]]+)?TYPE\b'

FAILURES=()

pass() { echo "  ✅ $1"; }
info() { echo "  ℹ️  $1"; }
warn() { echo "  ⚠️  $1"; }
fail() {
  echo "  ❌ $1"
  FAILURES+=("$1")
}

require_number() {
  if ! [[ "$2" =~ ^[0-9]{1,9}$ ]]; then
    echo "pre-flight: $1 must be a whole number, got '$2'" >&2
    exit 2
  fi
}

# timeout(1) is missing on stock macOS
with_timeout() {
  if command -v timeout > /dev/null 2>&1; then
    timeout "$TIMEOUT_SECONDS" "$@"
  else
    "$@"
  fi
}

check_environment() {
  echo "🔐 Environment variables"
  local name value bad=0
  for name in $REQUIRED_VARS; do
    value="${!name:-}"
    # Report names only: the values are secrets
    if [[ -z "${value//[[:space:]]/}" ]]; then
      fail "$name is not set"
      bad=1
    elif grep -qiE -- "$PLACEHOLDER_PATTERN" <<< "$value"; then
      fail "$name still has a placeholder value"
      bad=1
    fi
  done
  [[ $bad -eq 0 ]] && pass "All required variables are set"
}

check_disk() {
  echo "💾 Disk space"
  local available_kb
  available_kb="$(df -Pk "$DISK_PATH" 2> /dev/null | awk 'NR == 2 { print $4 }')"
  if ! [[ "$available_kb" =~ ^[0-9]+$ ]]; then
    fail "Could not read free disk space for $DISK_PATH"
  elif ((available_kb / 1024 < MIN_DISK_MB)); then
    fail "Only $((available_kb / 1024)) MB free on $DISK_PATH (need $MIN_DISK_MB MB)"
  else
    pass "$((available_kb / 1024)) MB free on $DISK_PATH"
  fi
}

run_sql() {
  PGCONNECT_TIMEOUT="$TIMEOUT_SECONDS" with_timeout \
    "$PSQL_BIN" "$DATABASE_URL" -X -q -A -t -v ON_ERROR_STOP=1 -c "$1" 2> /dev/null
}

# True when the SQL file can destroy data. Comments are removed and lines joined
# first, so statements that span lines are found.
is_destructive() {
  sed 's/--.*$//' "$1" | tr '\r\n' '  ' |
    sed -E 's:/\*([^*]|\*+[^*/])*\*+/: :g' |
    grep -qiE "$DESTRUCTIVE_PATTERN"
}

check_database() {
  echo "🐘 PostgreSQL and migrations"
  if [[ -z "${DATABASE_URL:-}" ]]; then
    fail "Database checks need DATABASE_URL"
    return
  fi
  if ! command -v "$PSQL_BIN" > /dev/null 2>&1; then
    fail "'$PSQL_BIN' not found; install the PostgreSQL client or set PSQL_BIN"
    return
  fi
  if [[ "$(run_sql 'SELECT 1')" != "1" ]]; then
    fail "Cannot connect to PostgreSQL"
    return
  fi
  pass "PostgreSQL is reachable"

  # The table does not exist before the first migration
  local ledger applied=""
  if ! ledger="$(run_sql "SELECT to_regclass('schema_migrations') IS NOT NULL")"; then
    fail "Could not look up the schema_migrations table"
    return
  fi
  if [[ "$ledger" == "t" ]] &&
    ! applied="$(run_sql 'SELECT version FROM schema_migrations')"; then
    fail "Could not read applied migrations"
    return
  fi

  # Same file selection and order as src/scripts/migrate.ts
  local files
  files="$(find "$MIGRATIONS_DIR" -maxdepth 1 -name '*.sql' ! -name '*.down.sql' 2> /dev/null |
    sed 's:.*/::' | grep -E '^[0-9]+_.+\.sql$' | LC_ALL=C sort)"
  if [[ -z "$files" ]]; then
    fail "No migrations found in $MIGRATIONS_DIR"
    return
  fi

  local approved=",${PREFLIGHT_APPROVED_MIGRATIONS:-},"
  approved="${approved//[[:space:]]/}"
  approved="${approved//.sql/}"

  local file version prefix seen_prefixes=" " pending=0 unapproved=()
  while IFS= read -r file; do
    version="${file%.sql}"
    prefix="${version%%_*}"

    grep -qxF -- "$version" <<< "$applied" && continue
    # Old ledgers hold only the number; migrate.ts maps it to the first file
    # that has that number
    if [[ "$seen_prefixes" != *" $prefix "* ]]; then
      seen_prefixes+="$prefix "
      grep -qxF -- "$prefix" <<< "$applied" && continue
    fi

    pending=$((pending + 1))
    if ! is_destructive "$MIGRATIONS_DIR/$file"; then
      info "Pending: $version"
    elif [[ "$approved" == *",$version,"* ]]; then
      warn "Pending, destructive, approved: $version"
    else
      fail "Pending destructive migration is not approved: $version"
      unapproved+=("$version")
    fi
  done <<< "$files"

  if [[ ${#unapproved[@]} -gt 0 ]]; then
    local list
    list="$(IFS=,; echo "${unapproved[*]}")"
    echo "     Review each one and confirm a backup exists, then approve this release with:"
    echo "     PREFLIGHT_APPROVED_MIGRATIONS=$list"
  elif [[ $pending -eq 0 ]]; then
    pass "No pending migrations"
  else
    pass "$pending pending migration(s), none blocking"
  fi
}

run_redis() {
  with_timeout "$REDIS_CLI_BIN" -u "$REDIS_URL" --no-auth-warning "$@" 2> /dev/null | tr -d '\r'
}

check_redis() {
  echo "🧰 Redis"
  if [[ -z "${REDIS_URL:-}" ]]; then
    fail "Redis checks need REDIS_URL"
    return
  fi
  if ! command -v "$REDIS_CLI_BIN" > /dev/null 2>&1; then
    fail "'$REDIS_CLI_BIN' not found; install the Redis client or set REDIS_CLI_BIN"
    return
  fi
  if [[ "$(run_redis PING)" != "PONG" ]]; then
    fail "Redis did not answer PING with PONG"
    return
  fi
  pass "Redis answered PONG"

  local memory used limit
  memory="$(run_redis INFO memory)"
  used="$(awk -F: '$1 == "used_memory" { print $2 }' <<< "$memory")"
  limit="$(awk -F: '$1 == "maxmemory" { print $2 }' <<< "$memory")"
  # maxmemory 0 means no limit, so the host's memory is the limit
  if [[ "${limit:-0}" == "0" ]]; then
    limit="$(awk -F: '$1 == "total_system_memory" { print $2 }' <<< "$memory")"
  fi
  if ! [[ "$used" =~ ^[0-9]+$ && "$limit" =~ ^[1-9][0-9]*$ ]]; then
    fail "Could not read Redis memory usage"
    return
  fi

  local percent=$((used * 100 / limit)) free_mb=$(((limit - used) / 1048576))
  if ((percent >= REDIS_MAX_MEMORY_PCT)); then
    fail "Redis memory is ${percent}% used, $free_mb MB available (limit ${REDIS_MAX_MEMORY_PCT}%)"
  else
    pass "Redis memory is ${percent}% used, $free_mb MB available"
  fi
}

check_horizon() {
  echo "🌐 Stellar Horizon"
  if [[ -z "${STELLAR_HORIZON_URL:-}" ]]; then
    fail "The Horizon check needs STELLAR_HORIZON_URL"
    return
  fi
  if ! command -v "$CURL_BIN" > /dev/null 2>&1; then
    fail "'$CURL_BIN' not found; install curl or set CURL_BIN"
    return
  fi

  # The app fails over between the listed nodes, so one reachable node is enough
  local urls url reachable=0
  IFS=',' read -ra urls <<< "${STELLAR_HORIZON_URL//[[:space:]]/}"
  for url in "${urls[@]}"; do
    [[ -z "$url" ]] && continue
    if "$CURL_BIN" -fsSL --max-time "$TIMEOUT_SECONDS" -o /dev/null "$url" 2> /dev/null; then
      pass "Reachable: $url"
      reachable=1
    else
      warn "Unreachable: $url"
    fi
  done
  [[ $reachable -eq 1 ]] || fail "No Horizon node is reachable"
}

run_deploy_checks() {
  REQUIRED_VARS="${PREFLIGHT_REQUIRED_VARS:-$DEFAULT_REQUIRED_VARS}"
  MIN_DISK_MB="${PREFLIGHT_MIN_DISK_MB:-1024}"
  DISK_PATH="${PREFLIGHT_DISK_PATH:-.}"
  REDIS_MAX_MEMORY_PCT="${PREFLIGHT_REDIS_MAX_MEMORY_PCT:-80}"
  MIGRATIONS_DIR="${PREFLIGHT_MIGRATIONS_DIR:-$ROOT_DIR/migrations}"
  TIMEOUT_SECONDS="${PREFLIGHT_TIMEOUT_SECONDS:-10}"
  PSQL_BIN="${PSQL_BIN:-psql}"
  REDIS_CLI_BIN="${REDIS_CLI_BIN:-redis-cli}"
  CURL_BIN="${CURL_BIN:-curl}"

  require_number PREFLIGHT_MIN_DISK_MB "$MIN_DISK_MB"
  require_number PREFLIGHT_REDIS_MAX_MEMORY_PCT "$REDIS_MAX_MEMORY_PCT"
  require_number PREFLIGHT_TIMEOUT_SECONDS "$TIMEOUT_SECONDS"

  echo "🚀 Deployment pre-flight"
  check_environment
  check_disk
  check_database
  check_redis
  check_horizon

  echo ""
  if [[ ${#FAILURES[@]} -gt 0 ]]; then
    echo "❌ Pre-flight failed with ${#FAILURES[@]} problem(s). Do not deploy:"
    printf '   - %s\n' "${FAILURES[@]}"
    exit 1
  fi
  echo "✅ Pre-flight passed. Ready to deploy."
}

case "${1:-}" in
  "") run_deploy_checks ;;
  --local) run_local_checks ;;
  -h | --help) usage ;;
  *)
    echo "pre-flight: unknown option '$1'" >&2
    usage >&2
    exit 2
    ;;
esac
