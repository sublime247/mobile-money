-- Migration: 20261218_add_sep38_quotes_purge_index
-- Description: Adds partial index on sep38_quotes(expires_at) for unexecuted
--              quotes to support fast batched cleanup of stale expired quotes
--              older than 30 days (#2656).
--
-- NOTE: Do NOT wrap in BEGIN/COMMIT — CREATE INDEX CONCURRENTLY cannot run
--       inside a transaction block.

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sep38_quotes_unexecuted_expires
  ON sep38_quotes (expires_at)
  WHERE status <> 'executed';
