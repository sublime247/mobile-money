-- Rollback: 20261218_add_stale_tx_watchdog_index
-- allow-lock: transactions is a partitioned table; Postgres does not support DROP INDEX CONCURRENTLY on partitioned tables
DROP INDEX IF EXISTS idx_transactions_stale_watchdog;
