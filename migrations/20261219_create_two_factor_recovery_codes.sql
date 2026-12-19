-- Migration: 20261219_create_two_factor_recovery_codes
-- Issue: #2615 Store Argon2id-hashed single-use TOTP 2FA backup recovery codes.

CREATE TABLE IF NOT EXISTS two_factor_recovery_codes (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash  TEXT        NOT NULL,
  used       BOOLEAN     NOT NULL DEFAULT FALSE,
  used_at    TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- allow-lock: table is newly created and empty in this migration
CREATE INDEX IF NOT EXISTS idx_two_factor_recovery_codes_user_unused
  ON two_factor_recovery_codes (user_id, created_at)
  WHERE used = FALSE;
