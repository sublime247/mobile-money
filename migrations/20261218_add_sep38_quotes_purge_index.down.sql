-- Rollback: 20261218_add_sep38_quotes_purge_index
-- Reverts: migrations/20261218_add_sep38_quotes_purge_index.sql

DROP INDEX CONCURRENTLY IF EXISTS idx_sep38_quotes_unexecuted_expires;
