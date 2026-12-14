DROP INDEX IF EXISTS idx_customer_risk_audit_user_created;
DROP TABLE IF EXISTS customer_risk_audit;

DELETE FROM aml_alerts WHERE transaction_id IS NULL;
ALTER TABLE aml_alerts
  ALTER COLUMN transaction_id SET NOT NULL;
