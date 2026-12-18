ALTER TABLE event_sync_state DROP COLUMN IF EXISTS last_ledger;

DROP TABLE IF EXISTS escrow_events;
