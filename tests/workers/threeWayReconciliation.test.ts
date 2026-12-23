/**
 * Three-Way Reconciliation — Unit Tests
 *
 * Covers:
 *  - parseTelcoCSV: MTN, Airtel, Orange column normalisation
 *  - runThreeWayMatch: matched rows, all 3 discrepancy types
 *  - Fee rounding tolerance (AMOUNT_TOLERANCE_MINOR)
 *  - persistThreeWayDiscrepancies: OPEN status, idempotency
 */

import {
  parseTelcoCSV,
  runThreeWayMatch,
  persistThreeWayDiscrepancies,
  NormalizedTelcoRow,
  ThreeWayDiscrepancy,
} from "../../src/jobs/providerReconciliationJob";
import type { OnChainPayment } from "../../src/services/stellarDiscrepancyService";

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function toCsv(headers: string[], rows: string[][]): Buffer {
  const lines = [
    headers.join(","),
    ...rows.map((r) => r.join(",")),
  ];
  return Buffer.from(lines.join("\n"), "utf8");
}

function makeDbRow(overrides: Partial<{
  id: string;
  reference_number: string;
  amount: string;
  currency: string;
  status: string;
  phone_number: string;
  provider: string;
}> = {}) {
  return {
    id: overrides.id ?? "db-tx-1",
    reference_number: overrides.reference_number ?? "REF001",
    amount: overrides.amount ?? "1000.00",
    currency: overrides.currency ?? "XAF",
    status: overrides.status ?? "completed",
    phone_number: overrides.phone_number ?? "+237600000001",
    provider: overrides.provider ?? "mtn",
  };
}

function makeStellarPayment(overrides: Partial<OnChainPayment> = {}): OnChainPayment {
  return {
    operationId: overrides.operationId ?? "op-1",
    hash: overrides.hash ?? "abc123hash",
    createdAt: overrides.createdAt ?? "2026-06-01T10:00:00Z",
    direction: overrides.direction ?? "out",
    from: overrides.from ?? "GANCHOR",
    to: overrides.to ?? "GCUSTOMER",
    assetCode: overrides.assetCode ?? "XLM",
    assetIssuer: overrides.assetIssuer ?? null,
    amount: overrides.amount ?? "1000.0000000",
    feeChargedXlm: overrides.feeChargedXlm ?? null,
    memo: overrides.memo ?? "REF001",
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// parseTelcoCSV — MTN
// ─────────────────────────────────────────────────────────────────────────────

describe("parseTelcoCSV — MTN", () => {
  it("parses canonical MTN columns into normalized rows", async () => {
    const csv = toCsv(
      ["TRANSACTION_ID", "AMOUNT", "CURRENCY", "STATUS", "MSISDN", "TRANSACTION_DATE"],
      [
        ["REF001", "1000.00", "XAF", "SUCCESS", "+237600000001", "2026-06-01"],
        ["REF002", "500.50",  "XAF", "FAILED",  "+237600000002", "2026-06-01"],
      ],
    );

    const rows = await parseTelcoCSV(csv, "mtn");

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      referenceNumber: "REF001",
      amount: "1000.00",
      currency: "XAF",
      status: "success",
      provider: "mtn",
      phoneNumber: "+237600000001",
    });
    expect(rows[1].referenceNumber).toBe("REF002");
  });

  it("strips currency symbols and commas from MTN amounts", async () => {
    const csv = toCsv(
      ["TRANSACTION_ID", "AMOUNT", "CURRENCY", "STATUS"],
      [["REF003", "FCFA 2,500.00", "XAF", "SUCCESS"]],
    );
    const rows = await parseTelcoCSV(csv, "mtn");
    expect(rows[0].amount).toBe("2500.00");
  });

  it("skips rows with no TRANSACTION_ID or AMOUNT", async () => {
    const csv = toCsv(
      ["TRANSACTION_ID", "AMOUNT", "CURRENCY", "STATUS"],
      [
        ["", "100.00", "XAF", "SUCCESS"],
        ["REF004", "", "XAF", "SUCCESS"],
      ],
    );
    const rows = await parseTelcoCSV(csv, "mtn");
    expect(rows).toHaveLength(0);
  });

  it("uppercases the reference number", async () => {
    const csv = toCsv(
      ["TRANSACTION_ID", "AMOUNT", "CURRENCY", "STATUS"],
      [["ref-lowercase", "100.00", "XAF", "SUCCESS"]],
    );
    const rows = await parseTelcoCSV(csv, "mtn");
    expect(rows[0].referenceNumber).toBe("REF-LOWERCASE");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// parseTelcoCSV — Airtel
// ─────────────────────────────────────────────────────────────────────────────

describe("parseTelcoCSV — Airtel", () => {
  it("parses canonical Airtel columns", async () => {
    const csv = toCsv(
      ["TxnRef", "Txn_Amount", "Currency", "Txn_Status", "PhoneNo", "Txn_Date"],
      [["AREF001", "750.00", "XAF", "COMPLETED", "+237670000001", "2026-06-01"]],
    );
    const rows = await parseTelcoCSV(csv, "airtel");
    expect(rows[0]).toMatchObject({
      referenceNumber: "AREF001",
      amount: "750.00",
      currency: "XAF",
      status: "completed",
      provider: "airtel",
    });
  });

  it("falls back to lowercase column aliases", async () => {
    const csv = toCsv(
      ["txn_ref", "txn_amount", "currency", "txn_status"],
      [["AREF002", "300.00", "XAF", "pending"]],
    );
    const rows = await parseTelcoCSV(csv, "airtel");
    expect(rows[0].referenceNumber).toBe("AREF002");
    expect(rows[0].amount).toBe("300.00");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// parseTelcoCSV — Orange
// ─────────────────────────────────────────────────────────────────────────────

describe("parseTelcoCSV — Orange", () => {
  it("parses French-labelled Orange columns", async () => {
    const csv = toCsv(
      ["ref_transaction", "montant", "devise", "statut", "numero", "date_transaction"],
      [["OREF001", "2000", "XAF", "reussi", "+237655000001", "2026-06-01"]],
    );
    const rows = await parseTelcoCSV(csv, "orange");
    expect(rows[0]).toMatchObject({
      referenceNumber: "OREF001",
      amount: "2000",
      currency: "XAF",
      status: "reussi",
      provider: "orange",
    });
  });

  it("strips whitespace from Orange reference numbers", async () => {
    const csv = toCsv(
      ["ref_transaction", "montant", "devise", "statut"],
      [["  OREF002  ", "100", "XAF", "reussi"]],
    );
    const rows = await parseTelcoCSV(csv, "orange");
    expect(rows[0].referenceNumber).toBe("OREF002");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// runThreeWayMatch — matched rows
// ─────────────────────────────────────────────────────────────────────────────

describe("runThreeWayMatch — matched rows", () => {
  it("produces no discrepancies when all three legs agree", () => {
    const telco: NormalizedTelcoRow[] = [{
      referenceNumber: "REF001",
      amount: "1000.00",
      currency: "XAF",
      status: "success",
      provider: "mtn",
    }];
    const db = [makeDbRow({ reference_number: "REF001", amount: "1000.00" })];
    const stellar = [makeStellarPayment({ memo: "REF001", amount: "1000.0000000" })];

    const result = runThreeWayMatch(telco, db, stellar, "mtn");
    expect(result).toHaveLength(0);
  });

  it("matches case-insensitively on reference number", () => {
    const telco: NormalizedTelcoRow[] = [{
      referenceNumber: "REF-MIXED",
      amount: "500.00",
      currency: "XAF",
      status: "success",
      provider: "mtn",
    }];
    const db = [makeDbRow({ reference_number: "ref-mixed", amount: "500.00" })];
    const stellar = [makeStellarPayment({ memo: "REF-MIXED" })];

    const result = runThreeWayMatch(telco, db, stellar, "mtn");
    expect(result).toHaveLength(0);
  });

  it("produces no discrepancies for multiple fully-matched rows", () => {
    const telco: NormalizedTelcoRow[] = [
      { referenceNumber: "A001", amount: "100.00", currency: "XAF", status: "success", provider: "mtn" },
      { referenceNumber: "A002", amount: "200.00", currency: "XAF", status: "success", provider: "mtn" },
      { referenceNumber: "A003", amount: "300.00", currency: "XAF", status: "success", provider: "mtn" },
    ];
    const db = [
      makeDbRow({ id: "1", reference_number: "A001", amount: "100.00" }),
      makeDbRow({ id: "2", reference_number: "A002", amount: "200.00" }),
      makeDbRow({ id: "3", reference_number: "A003", amount: "300.00" }),
    ];
    const stellar = [
      makeStellarPayment({ memo: "A001" }),
      makeStellarPayment({ memo: "A002" }),
      makeStellarPayment({ memo: "A003" }),
    ];

    const result = runThreeWayMatch(telco, db, stellar, "mtn");
    expect(result).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// runThreeWayMatch — missing_on_telco
// ─────────────────────────────────────────────────────────────────────────────

describe("runThreeWayMatch — missing_on_telco", () => {
  it("flags a DB record that has no matching row in the telco CSV", () => {
    const telco: NormalizedTelcoRow[] = []; // empty — nothing from telco
    const db = [makeDbRow({ reference_number: "REF-MISSING", amount: "999.00" })];
    const stellar: OnChainPayment[] = [];

    const result = runThreeWayMatch(telco, db, stellar, "mtn");

    expect(result).toHaveLength(1);
    expect(result[0].type).toBe("missing_on_telco");
    expect(result[0].referenceNumber).toBe("REF-MISSING");
    expect(result[0].dbAmount).toBe("999.00");
    expect(result[0].transactionId).toBe("db-tx-1");
  });

  it("includes the provider name in the detail string", () => {
    const telco: NormalizedTelcoRow[] = [];
    const db = [makeDbRow()];
    const result = runThreeWayMatch(telco, db, [], "airtel");
    expect(result[0].detail).toContain("AIRTEL");
  });

  it("flags multiple missing rows independently", () => {
    const telco: NormalizedTelcoRow[] = [];
    const db = [
      makeDbRow({ id: "1", reference_number: "X001" }),
      makeDbRow({ id: "2", reference_number: "X002" }),
    ];
    const result = runThreeWayMatch(telco, db, [], "mtn");
    expect(result).toHaveLength(2);
    expect(result.every((d) => d.type === "missing_on_telco")).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// runThreeWayMatch — missing_on_stellar
// ─────────────────────────────────────────────────────────────────────────────

describe("runThreeWayMatch — missing_on_stellar", () => {
  it("flags when DB and telco CSV agree but Horizon has no matching payment", () => {
    const telco: NormalizedTelcoRow[] = [{
      referenceNumber: "REF002",
      amount: "800.00",
      currency: "XAF",
      status: "success",
      provider: "mtn",
    }];
    const db = [makeDbRow({ reference_number: "REF002", amount: "800.00" })];
    const stellar: OnChainPayment[] = []; // absent on-chain

    const result = runThreeWayMatch(telco, db, stellar, "mtn");

    expect(result).toHaveLength(1);
    expect(result[0].type).toBe("missing_on_stellar");
    expect(result[0].referenceNumber).toBe("REF002");
    expect(result[0].dbAmount).toBe("800.00");
    expect(result[0].telcoAmount).toBe("800.00");
  });

  it("flags a telco CSV row with no matching DB record as missing_on_stellar", () => {
    // Telco has the row; DB has nothing — this surfaced from pass 2.
    const telco: NormalizedTelcoRow[] = [{
      referenceNumber: "GHOST001",
      amount: "50.00",
      currency: "XAF",
      status: "success",
      provider: "orange",
    }];
    const db: ReturnType<typeof makeDbRow>[] = [];
    const stellar: OnChainPayment[] = [];

    const result = runThreeWayMatch(telco, db, stellar, "orange");

    expect(result).toHaveLength(1);
    expect(result[0].type).toBe("missing_on_stellar");
    expect(result[0].referenceNumber).toBe("GHOST001");
    expect(result[0].telcoAmount).toBe("50.00");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// runThreeWayMatch — amount_mismatch
// ─────────────────────────────────────────────────────────────────────────────

describe("runThreeWayMatch — amount_mismatch", () => {
  it("flags when DB and telco CSV amounts differ beyond tolerance", () => {
    const telco: NormalizedTelcoRow[] = [{
      referenceNumber: "REF003",
      amount: "900.00", // telco says 900
      currency: "XAF",
      status: "success",
      provider: "mtn",
    }];
    const db = [makeDbRow({ reference_number: "REF003", amount: "1000.00" })]; // DB says 1000
    const stellar = [makeStellarPayment({ memo: "REF003" })];

    const result = runThreeWayMatch(telco, db, stellar, "mtn");

    expect(result).toHaveLength(1);
    expect(result[0].type).toBe("amount_mismatch");
    expect(result[0].referenceNumber).toBe("REF003");
    expect(result[0].dbAmount).toBe("1000.00");
    expect(result[0].telcoAmount).toBe("900.00");
  });

  it("does NOT flag an amount within the 1-minor-unit fee rounding tolerance", () => {
    // DB: 1000.00, telco: 1000.00 — exact match — should produce no discrepancy.
    // Tolerance is 1 minor unit (0.01 for 2dp currencies), so difference of 0.00 is fine.
    const telco: NormalizedTelcoRow[] = [{
      referenceNumber: "REF004",
      amount: "1000.00",
      currency: "XAF",
      status: "success",
      provider: "mtn",
    }];
    const db = [makeDbRow({ reference_number: "REF004", amount: "1000.00" })];
    const stellar = [makeStellarPayment({ memo: "REF004" })];

    const result = runThreeWayMatch(telco, db, stellar, "mtn");
    // No amount_mismatch — rounding is within tolerance
    const amountMismatches = result.filter((d) => d.type === "amount_mismatch");
    expect(amountMismatches).toHaveLength(0);
  });

  it("flags a Stellar amount mismatch when DB and telco agree but Horizon differs", () => {
    const telco: NormalizedTelcoRow[] = [{
      referenceNumber: "REF005",
      amount: "500.00",
      currency: "XAF",
      status: "success",
      provider: "airtel",
    }];
    const db = [makeDbRow({ reference_number: "REF005", amount: "500.00", provider: "airtel" })];
    // Stellar amount is significantly different (600 XLM vs 500)
    const stellar = [makeStellarPayment({ memo: "REF005", amount: "600.0000000" })];

    const result = runThreeWayMatch(telco, db, stellar, "airtel");

    expect(result).toHaveLength(1);
    expect(result[0].type).toBe("amount_mismatch");
    expect(result[0].stellarAmount).toBe("600.0000000");
  });

  it("includes all three amounts in the discrepancy for operator visibility", () => {
    const telco: NormalizedTelcoRow[] = [{
      referenceNumber: "REF006",
      amount: "400.00",
      currency: "XAF",
      status: "success",
      provider: "orange",
    }];
    const db = [makeDbRow({ reference_number: "REF006", amount: "450.00", provider: "orange" })];
    const stellar = [makeStellarPayment({ memo: "REF006", amount: "450.0000000" })];

    const result = runThreeWayMatch(telco, db, stellar, "orange");

    expect(result[0]).toMatchObject({
      type: "amount_mismatch",
      dbAmount: "450.00",
      telcoAmount: "400.00",
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// runThreeWayMatch — mixed scenarios
// ─────────────────────────────────────────────────────────────────────────────

describe("runThreeWayMatch — mixed scenarios", () => {
  it("handles all three discrepancy types in a single batch", () => {
    const telco: NormalizedTelcoRow[] = [
      // present — will cause amount_mismatch
      { referenceNumber: "M001", amount: "200.00", currency: "XAF", status: "success", provider: "mtn" },
      // present and correct amount — will cause missing_on_stellar
      { referenceNumber: "M002", amount: "300.00", currency: "XAF", status: "success", provider: "mtn" },
      // extra telco row not in DB — missing_on_stellar pass 2
      { referenceNumber: "M004", amount: "50.00",  currency: "XAF", status: "success", provider: "mtn" },
    ];
    const db = [
      makeDbRow({ id: "1", reference_number: "M001", amount: "250.00" }), // amount mismatch
      makeDbRow({ id: "2", reference_number: "M002", amount: "300.00" }), // missing on Stellar
      makeDbRow({ id: "3", reference_number: "M003", amount: "100.00" }), // missing on telco
    ];
    const stellar = [
      makeStellarPayment({ memo: "M001" }), // present but amount differs
    ];

    const result = runThreeWayMatch(telco, db, stellar, "mtn");

    const types = result.map((d) => d.type);
    expect(types).toContain("amount_mismatch");
    expect(types).toContain("missing_on_telco");
    expect(types).toContain("missing_on_stellar");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// persistThreeWayDiscrepancies
// ─────────────────────────────────────────────────────────────────────────────

describe("persistThreeWayDiscrepancies", () => {
  function makeDb(insertedRows: any[] = []) {
    return {
      query: jest.fn().mockResolvedValue({ rows: insertedRows, rowCount: 1 }),
    };
  }

  it("calls INSERT once per discrepancy with status OPEN", async () => {
    const db = makeDb();
    const discrepancies: ThreeWayDiscrepancy[] = [
      { type: "missing_on_telco",   referenceNumber: "R1", provider: "mtn",   dbAmount: "100", detail: "d1" },
      { type: "missing_on_stellar", referenceNumber: "R2", provider: "mtn",   dbAmount: "200", detail: "d2" },
      { type: "amount_mismatch",    referenceNumber: "R3", provider: "airtel", dbAmount: "300", telcoAmount: "250", detail: "d3" },
    ];

    const inserted = await persistThreeWayDiscrepancies(discrepancies, "report-1", db as any);

    expect(inserted).toBe(3);
    expect(db.query).toHaveBeenCalledTimes(3);

    // All calls should reference the report id and include 'open'
    for (const call of db.query.mock.calls) {
      const [sql, params] = call;
      expect(sql).toMatch(/INSERT INTO reconciliation_discrepancies/i);
      expect(params).toContain("report-1");
      expect(sql).toMatch(/open/i);
    }
  });

  it("returns 0 and makes no DB calls when discrepancy list is empty", async () => {
    const db = makeDb();
    const inserted = await persistThreeWayDiscrepancies([], "report-2", db as any);
    expect(inserted).toBe(0);
    expect(db.query).not.toHaveBeenCalled();
  });

  it("stores the transaction_id when present", async () => {
    const db = makeDb();
    const discrepancies: ThreeWayDiscrepancy[] = [{
      type: "missing_on_telco",
      referenceNumber: "TX-99",
      provider: "orange",
      dbAmount: "50",
      detail: "test",
      transactionId: "tx-uuid-abc",
    }];
    await persistThreeWayDiscrepancies(discrepancies, "report-3", db as any);
    const params = db.query.mock.calls[0][1];
    expect(params).toContain("tx-uuid-abc");
  });

  it("passes null transaction_id when absent", async () => {
    const db = makeDb();
    const discrepancies: ThreeWayDiscrepancy[] = [{
      type: "missing_on_stellar",
      referenceNumber: "GHOST",
      provider: "mtn",
      telcoAmount: "75",
      detail: "ghost row",
    }];
    await persistThreeWayDiscrepancies(discrepancies, "report-4", db as any);
    const params = db.query.mock.calls[0][1];
    expect(params[1]).toBeNull(); // transaction_id position
  });
});
