-- Migration: add_escrow_event_checkpoint
-- Issue: #2704 Persist the escrow event cursor together with processed events.

CREATE TABLE IF NOT EXISTS escrow_events (
  id          BIGSERIAL PRIMARY KEY,
  tx_hash     VARCHAR(64) NOT NULL,
  event_index INTEGER     NOT NULL DEFAULT 0,
  ledger      BIGINT      NOT NULL,
  event_type  VARCHAR(16) NOT NULL,
  payload     JSONB       NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tx_hash, event_index)
);

ALTER TABLE event_sync_state
  ADD COLUMN IF NOT EXISTS last_ledger BIGINT NOT NULL DEFAULT 0;
