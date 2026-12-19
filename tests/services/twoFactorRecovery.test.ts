import {
  consumeRecoveryCode,
  enrollRecoveryCodes,
  generateRecoveryCodes,
  generateTOTPSecret,
  getRemainingRecoveryCodeCount,
  hashRecoveryCode,
  hashRecoveryCodes,
  RECOVERY_CODE_ALPHABET,
  RECOVERY_CODE_COUNT,
  RECOVERY_CODE_LENGTH,
  RecoveryCodeDbPool,
  verifyRecoveryCodeHash,
} from "../../src/auth/2fa";

interface StoredRecoveryRow {
  id: string;
  user_id: string;
  code_hash: string;
  used: boolean;
  used_at: Date | null;
  created_at: Date;
}

/**
 * Minimal in-memory PostgreSQL pool stub for `two_factor_recovery_codes` that
 * faithfully models transactions (BEGIN/COMMIT/ROLLBACK) and atomic conditional
 * single-use updates (`WHERE id = $1 AND user_id = $2 AND used = FALSE`).
 */
function createInMemoryRecoveryDb() {
  let rows: StoredRecoveryRow[] = [];
  let txSnapshot: StoredRecoveryRow[] | null = null;
  let idCounter = 0;

  const executeQuery = async (
    text: string,
    params: unknown[] = [],
  ): Promise<{ rows: Record<string, unknown>[] }> => {
    const sql = text.replace(/\s+/g, " ").trim();

    if (sql === "BEGIN") {
      txSnapshot = rows.map((row) => ({ ...row }));
      return { rows: [] };
    }

    if (sql === "COMMIT") {
      txSnapshot = null;
      return { rows: [] };
    }

    if (sql === "ROLLBACK") {
      if (txSnapshot !== null) {
        rows = txSnapshot;
        txSnapshot = null;
      }
      return { rows: [] };
    }

    if (
      sql.startsWith("DELETE FROM two_factor_recovery_codes WHERE user_id = $1")
    ) {
      const userId = String(params[0]);
      rows = rows.filter((row) => row.user_id !== userId);
      return { rows: [] };
    }

    if (
      sql.startsWith(
        "INSERT INTO two_factor_recovery_codes (user_id, code_hash) VALUES ($1, $2)",
      )
    ) {
      idCounter += 1;
      rows.push({
        id: `rec-${idCounter}`,
        user_id: String(params[0]),
        code_hash: String(params[1]),
        used: false,
        used_at: null,
        created_at: new Date(),
      });
      return { rows: [] };
    }

    if (
      sql.startsWith(
        "SELECT id, code_hash FROM two_factor_recovery_codes WHERE user_id = $1 AND used = FALSE",
      )
    ) {
      const userId = String(params[0]);
      return {
        rows: rows
          .filter((row) => row.user_id === userId && !row.used)
          .map((row) => ({ id: row.id, code_hash: row.code_hash })),
      };
    }

    if (
      sql.startsWith(
        "UPDATE two_factor_recovery_codes SET used = TRUE, used_at = CURRENT_TIMESTAMP WHERE id = $1 AND user_id = $2 AND used = FALSE RETURNING id",
      )
    ) {
      const id = String(params[0]);
      const userId = String(params[1]);
      const match = rows.find(
        (row) => row.id === id && row.user_id === userId && !row.used,
      );
      if (!match) {
        return { rows: [] };
      }
      match.used = true;
      match.used_at = new Date();
      return { rows: [{ id: match.id }] };
    }

    if (
      sql.startsWith(
        "SELECT COUNT(*) AS count FROM two_factor_recovery_codes WHERE user_id = $1 AND used = FALSE",
      )
    ) {
      const userId = String(params[0]);
      const count = rows.filter(
        (row) => row.user_id === userId && !row.used,
      ).length;
      return { rows: [{ count: String(count) }] };
    }

    throw new Error(`Unexpected SQL in test stub: ${sql}`);
  };

  const pool: RecoveryCodeDbPool = {
    query: executeQuery,
    connect: async () => ({
      query: executeQuery,
      release: () => undefined,
    }),
  };

  return {
    pool,
    getRows: () => rows,
  };
}

describe("TOTP 2FA Backup Recovery Codes (#2615)", () => {
  describe("generation", () => {
    it("generates 10 unique cryptographically random 10-character recovery codes", () => {
      const codes = generateRecoveryCodes();
      const allowedChars = new Set(RECOVERY_CODE_ALPHABET.split(""));

      expect(codes).toHaveLength(RECOVERY_CODE_COUNT);
      expect(new Set(codes).size).toBe(RECOVERY_CODE_COUNT);

      for (const code of codes) {
        expect(code).toHaveLength(RECOVERY_CODE_LENGTH);
        for (const ch of code) {
          expect(allowedChars.has(ch)).toBe(true);
        }
      }

      // Two consecutive generations should not produce the same set
      const secondSet = generateRecoveryCodes();
      expect(secondSet).not.toEqual(codes);
    });

    it("includes 10 recovery codes of length 10 on TOTP 2FA enrollment", () => {
      const enrollment = generateTOTPSecret("alice@example.com");

      expect(enrollment.secret).toBeTruthy();
      expect(enrollment.qrCode).toContain("otpauth://totp/");
      expect(enrollment.backupCodes).toHaveLength(10);
      for (const code of enrollment.backupCodes) {
        expect(code).toHaveLength(10);
      }
    });
  });

  describe("Argon2id hashing and enrollment persistence", () => {
    it("hashes recovery codes exclusively with Argon2id and verifies them", async () => {
      const codes = generateRecoveryCodes(2);
      const hashes = await hashRecoveryCodes(codes);

      expect(hashes).toHaveLength(2);
      for (let i = 0; i < codes.length; i++) {
        expect(hashes[i].startsWith("$argon2id$")).toBe(true);
        expect(hashes[i]).not.toContain(codes[i]);
        expect(await verifyRecoveryCodeHash(codes[i], hashes[i])).toBe(true);
        expect(
          await verifyRecoveryCodeHash(
            `${codes[i].slice(0, 5).toLowerCase()}-${codes[i].slice(5)}`,
            hashes[i],
          ),
        ).toBe(true);
        expect(await verifyRecoveryCodeHash("WRONG12345", hashes[i])).toBe(
          false,
        );
      }
    });

    it("persists only Argon2id hashes in PostgreSQL and returns plaintext codes once", async () => {
      const db = createInMemoryRecoveryDb();
      const userId = "11111111-1111-4111-8111-111111111111";

      const plaintextCodes = await enrollRecoveryCodes(userId, db.pool);
      const storedRows = db.getRows();

      expect(plaintextCodes).toHaveLength(10);
      expect(storedRows).toHaveLength(10);

      for (let i = 0; i < 10; i++) {
        expect(storedRows[i].user_id).toBe(userId);
        expect(storedRows[i].used).toBe(false);
        expect(storedRows[i].used_at).toBeNull();
        expect(storedRows[i].code_hash.startsWith("$argon2id$")).toBe(true);
        expect(storedRows[i].code_hash).not.toBe(plaintextCodes[i]);
      }

      expect(await getRemainingRecoveryCodeCount(userId, db.pool)).toBe(10);
    });

    it("replaces previous recovery codes cleanly when re-enrolling", async () => {
      const db = createInMemoryRecoveryDb();
      const userId = "22222222-2222-4222-8222-222222222222";

      const firstBatch = await enrollRecoveryCodes(userId, db.pool);
      const secondBatch = await enrollRecoveryCodes(userId, db.pool);

      expect(db.getRows()).toHaveLength(10);
      expect(
        (await consumeRecoveryCode(userId, firstBatch[0], db.pool)).valid,
      ).toBe(false);
      expect(
        (await consumeRecoveryCode(userId, secondBatch[0], db.pool)).valid,
      ).toBe(true);
    });
  });

  describe("single-use consumption and reuse rejection", () => {
    it("consumes a valid recovery code once, marks it used, and rejects reuse", async () => {
      const db = createInMemoryRecoveryDb();
      const userId = "33333333-3333-4333-8333-333333333333";

      const plaintextCodes = await enrollRecoveryCodes(userId, db.pool);
      const targetCode = plaintextCodes[3];

      // First consumption succeeds
      const firstAttempt = await consumeRecoveryCode(
        userId,
        targetCode,
        db.pool,
      );
      expect(firstAttempt.valid).toBe(true);
      expect(firstAttempt.codeId).toBeDefined();
      expect(firstAttempt.remainingCount).toBe(9);

      const usedRow = db.getRows().find((r) => r.id === firstAttempt.codeId);
      expect(usedRow?.used).toBe(true);
      expect(usedRow?.used_at).toBeInstanceOf(Date);
      expect(await getRemainingRecoveryCodeCount(userId, db.pool)).toBe(9);

      // Immediate reuse of the same code MUST be rejected
      const reuseAttempt = await consumeRecoveryCode(
        userId,
        targetCode,
        db.pool,
      );
      expect(reuseAttempt).toEqual({ valid: false });
      expect(await getRemainingRecoveryCodeCount(userId, db.pool)).toBe(9);

      // Other unused codes remain valid
      const nextCodeAttempt = await consumeRecoveryCode(
        userId,
        plaintextCodes[4].toLowerCase(),
        db.pool,
      );
      expect(nextCodeAttempt.valid).toBe(true);
      expect(nextCodeAttempt.remainingCount).toBe(8);
    });

    it("rejects invalid codes, empty inputs, and concurrent double-spend races", async () => {
      const db = createInMemoryRecoveryDb();
      const userId = "44444444-4444-4444-8444-444444444444";

      await enrollRecoveryCodes(userId, db.pool);

      expect(await consumeRecoveryCode(userId, "INVALID999", db.pool)).toEqual({
        valid: false,
      });
      expect(await consumeRecoveryCode(userId, "", db.pool)).toEqual({
        valid: false,
      });

      // Simulate concurrent race: SELECT sees an unused row, but UPDATE returns 0 rows
      const code = "ABCD2345EF";
      const hash = await hashRecoveryCode(code);
      const racingPool: RecoveryCodeDbPool = {
        query: jest.fn(),
        connect: async () => ({
          query: jest
            .fn()
            .mockResolvedValueOnce({ rows: [{ id: "rec-race", code_hash: hash }] })
            .mockResolvedValueOnce({ rows: [] }),
          release: jest.fn(),
        }),
      };

      const raceResult = await consumeRecoveryCode(userId, code, racingPool);
      expect(raceResult).toEqual({ valid: false });
    });
  });
});
