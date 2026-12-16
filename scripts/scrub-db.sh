#!/usr/bin/env bash

# Exit immediately if a command exits with a non-zero status,
# treat unset variables as an error, and fail pipelines if any command fails.
set -euo pipefail

echo "=================================================="
echo "🛡️  Starting Nightly Data Scrub Pipeline"
echo "=================================================="

# Never run this where the environment says it is production.
if [ "${ENVIRONMENT:-}" = "production" ]; then
    echo "❌ ERROR: refusing to run with ENVIRONMENT=production."
    exit 1
fi

# 1. Validate Environment Variables
if [ -z "${PROD_DB_URL:-}" ] || [ -z "${STAGING_DB_URL:-}" ]; then
    echo "❌ ERROR: PROD_DB_URL and STAGING_DB_URL must be set."
    echo "Usage: PROD_DB_URL=... STAGING_DB_URL=... ./scrub-db.sh"
    exit 1
fi

if [ "$PROD_DB_URL" = "$STAGING_DB_URL" ]; then
    echo "❌ ERROR: STAGING_DB_URL must not be the production database."
    exit 1
fi

# Set SCRUB_SALT to get the same fake values across runs.
SCRUB_SALT="${SCRUB_SALT:-$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')}"

TEMP_DB_NAME="scrub_temp_$(date +%s)"
# Extract connection string without the DB name for the temp DB creation
LOCAL_PG_URL="postgresql://postgres:postgres@localhost:5432"

echo "📦 Step 1: Creating ephemeral scrubbing database ($TEMP_DB_NAME)..."
psql "$LOCAL_PG_URL/postgres" -c "CREATE DATABASE $TEMP_DB_NAME;" > /dev/null

trap 'psql "$LOCAL_PG_URL/postgres" -c "DROP DATABASE IF EXISTS $TEMP_DB_NAME;" > /dev/null' EXIT

echo "⬇️  Step 2: Dumping PROD and restoring to ephemeral database..."
# Use pg_dump to pull data and pipe it directly into the temp database
pg_dump "$PROD_DB_URL" --no-owner --no-acl | psql "$LOCAL_PG_URL/$TEMP_DB_NAME" > /dev/null

echo "🧹 Step 3: Scrubbing PII and financial data..."
# Only columns that exist are touched. Ids, amounts and statuses are left alone,
# and equal inputs give equal outputs so rows still match across tables.
psql "$LOCAL_PG_URL/$TEMP_DB_NAME" -v ON_ERROR_STOP=1 -v salt="$SCRUB_SALT" > /dev/null << 'EOF'
    BEGIN;

    SELECT set_config('scrub.salt', :'salt', true);

    DO $$
    DECLARE
        salt text := current_setting('scrub.salt');
        col record;
        replacement text;
    BEGIN
        FOR col IN
            SELECT c.relname AS tbl, a.attname AS name
              FROM pg_attribute a
              JOIN pg_class c ON c.oid = a.attrelid
              JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public'
               AND c.relkind IN ('r', 'p')
               AND NOT c.relispartition
               AND a.attnum > 0
               AND NOT a.attisdropped
               AND a.attname IN ('first_name', 'last_name', 'email', 'email_hash', 'phone',
                                 'phone_number', 'national_id', 'two_factor_secret',
                                 'password_hash', 'api_key', 'reference_note')
        LOOP
            replacement := CASE
                WHEN col.name = 'email' THEN
                    format('''user_'' || substr(md5(%L || %I::text), 1, 16) || ''@staging.local''', salt, col.name)
                WHEN col.name IN ('phone', 'phone_number') THEN
                    format('''+999'' || substr(translate(md5(%L || %I::text), ''abcdef'', ''012345''), 1, 12)', salt, col.name)
                WHEN col.name IN ('national_id', 'api_key') THEN
                    format('''x_'' || substr(md5(%L || %I::text), 1, 16)', salt, col.name)
                WHEN col.name IN ('two_factor_secret', 'email_hash') THEN 'NULL'
                WHEN col.name = 'password_hash' THEN quote_literal('scrypt:masked')
                ELSE quote_literal('Scrubbed')
            END;

            EXECUTE format('UPDATE public.%I SET %I = %s WHERE %I IS NOT NULL',
                           col.tbl, col.name, replacement, col.name);
        END LOOP;

        IF to_regclass('public.api_keys') IS NOT NULL THEN
            DELETE FROM public.api_keys;
        END IF;
    END
    $$;

    COMMIT;
EOF

echo "⬆️  Step 4: Pushing sanitized data to STAGING..."
# Dump the scrubbed temp DB and pipe it directly into the Staging DB
pg_dump "$LOCAL_PG_URL/$TEMP_DB_NAME" --clean --no-owner | psql "$STAGING_DB_URL" > /dev/null

echo "🗑️  Step 5: Cleaning up ephemeral database..."
psql "$LOCAL_PG_URL/postgres" -c "DROP DATABASE $TEMP_DB_NAME;" > /dev/null
trap - EXIT

echo "✅ Success: Staging environment has been refreshed with secure, scrubbed data!"