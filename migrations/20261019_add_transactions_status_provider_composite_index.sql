-- Migration: 20261019_add_transactions_status_provider_composite_index
-- Issue: #2289
-- Description: Add composite index on (status, created_at DESC, provider) to
--              eliminate sequential table scans during background watchdog checks
--              and merchant dashboard status filtering.
--
-- The CONCURRENTLY keyword is omitted because transactions is a partitioned table
-- and PostgreSQL does not support CREATE INDEX CONCURRENTLY on a partitioned parent.
--
-- NOTE: transactions is a partitioned table, so CREATE INDEX CONCURRENTLY is
-- not supported by PostgreSQL on the parent partitioned table.
--
-- EXPLAIN ANALYZE validation (run after migration):
--   EXPLAIN ANALYZE
--     SELECT id, status, created_at, provider
--     FROM transactions
--     WHERE status = 'pending'
--     ORDER BY created_at DESC
--     LIMIT 50;
--
-- Expected plan: Index Scan using idx_transactions_status_created_provider on transactions

CREATE INDEX IF NOT EXISTS idx_transactions_status_created_provider
  ON transactions (status, created_at DESC, provider);
