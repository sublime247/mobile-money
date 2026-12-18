-- Migration: 20261218_add_stale_tx_watchdog_index
-- Description: Adds partial index supporting the stale transaction watchdog
--              indexed scan over non-terminal intermediate states
--              ('pending', 'processing', 'awaiting_provider') (#2654).
--
-- NOTE: Do NOT wrap in BEGIN/COMMIT — the migration runner handles that.

-- allow-lock: transactions is a partitioned table; Postgres does not support CREATE INDEX CONCURRENTLY on partitioned tables
CREATE INDEX IF NOT EXISTS idx_transactions_stale_watchdog
  ON transactions (status, updated_at)
  WHERE status IN ('pending', 'processing', 'awaiting_provider');
