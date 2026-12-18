-- Rollback: 20261019_create_outbox_events
-- Issue: #2280

DROP TRIGGER  IF EXISTS trg_outbox_events_updated_at      ON outbox_events;
DROP FUNCTION IF EXISTS set_outbox_events_updated_at();
DROP INDEX    IF EXISTS idx_outbox_events_merchant_id;
DROP INDEX    IF EXISTS idx_outbox_events_status_next_attempt;

ALTER TABLE outbox_events
  DROP COLUMN IF EXISTS response_time_ms,
  DROP COLUMN IF EXISTS last_error,
  DROP COLUMN IF EXISTS last_http_status,
  DROP COLUMN IF EXISTS delivered_at,
  DROP COLUMN IF EXISTS webhook_url,
  DROP COLUMN IF EXISTS merchant_id;
