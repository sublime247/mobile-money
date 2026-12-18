/**
 * Property-based fuzzing of everything that parses untrusted input before it
 * reaches business logic: webhook payloads and signatures, pagination
 * cursors, MSISDNs, currencies and amounts.
 *
 * Contract under test: for ANY input a parser either returns a well-formed
 * value or throws a deliberate validation error. TypeError, RangeError and
 * friends mean an assumption about the input leaked through and would surface
 * as an HTTP 500.
 *
 * Failures print a seed and a shrunk counterexample; replay them by passing
 * `{ seed, path }` to `fuzz()`.
 */
jest.mock("../../src/utils/logger", () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import { generateKeyPairSync } from "crypto";
import fc from "fast-check";
import { ZodError } from "zod";
import {
  mapOrangeCiStatus,
  parseOrangeCiXml,
} from "../../src/providers/orange/orangeCiXmlParser";
import {
  normalizeMsisdn as normalizeMoovMsisdn,
  validateMsisdn,
} from "../../src/providers/moov/moovClient";
import {
  normalizeBillReference,
  normalizeMsisdn as normalizeKenyanMsisdn,
} from "../../src/providers/mpesa/c2b";
import {
  parseMpesaCallbackTimestamp,
  verifyMpesaCallbackHmac,
  verifyMpesaCallbackSignature,
} from "../../src/providers/mpesa/callbackVerification";
import {
  compareWaveSignatures,
  computeWaveExpectedSignature,
  isWaveTimestampFresh,
  parseWaveSignatureHeader,
} from "../../src/providers/wave/waveSignatureValidator";
import { verifyWaveWebhookSignature } from "../../src/providers/wave/waveWebhook";
import {
  validateDepositLimits,
  parseProviderFees,
} from "../../src/services/feeCalculator";
import { decodeLedgerEntryCursor } from "../../src/services/ledgerService";
import { normalizeAmount } from "../../src/services/mobilemoney/mpesaReconciliation";
import { parseWebhookPayload } from "../../src/services/webhookSchema";
import { validateCemacRib } from "../../src/utils/bankValidator";
import { PrecisionValidator } from "../../src/utils/currency/PrecisionValidator";
import { mapProviderError } from "../../src/utils/errorMapper";
import { decodeCursor, encodeCursor } from "../../src/utils/pagination";
import {
  CEMAC_WAEMU_REGIONS,
  detectProvider,
  formatPhoneForProvider,
  formatPhoneNumber,
  normalizeCemacWaemuE164,
  validatePhoneNumber,
  validatePhoneProviderMatch,
} from "../../src/utils/phoneUtils";
import { safeCompare } from "../../src/utils/safeCompare";
import { validateMemo } from "../../src/utils/stellarValidators";
import { parseStatusFilter } from "../../src/utils/transactionFilters";
import {
  validateCountryCode,
  validatePassportNumber,
} from "../../src/utils/validators";
import {
  createWebhookSignature,
  verifyWebhookSignature,
} from "../../src/utils/webhookSigner";
import {
  normalizeEcoCashCurrency,
  validateEcoCashDisbursement,
  validateEcoCashPayment,
} from "../../src/validators/ecocashValidator";

jest.setTimeout(30_000);

const NUM_RUNS = 1_000;
const SUITE_BUDGET_MS = 5_000;

// ---------------------------------------------------------------------------
// Arbitraries
// ---------------------------------------------------------------------------

/** Unicode and "magic" strings that commonly break string handling. */
const edgeString = fc.constantFrom(
  "",
  " ",
  "\0",
  "\uD800", // lone surrogate
  "﻿+237670000000",
  "‮000076732+", // right-to-left override
  "+٢٣٧٦٧٠٠٠٠٠٠٠", // Arabic-Indic digits
  "＋２３７６７００００００", // full-width digits
  "👩‍👩‍👧‍👦",
  "é".repeat(64),
  "é",
  "__proto__",
  "constructor",
  "toString",
  "hasOwnProperty",
  "NaN",
  "-Infinity",
  "1e309",
  "0x10",
  "9".repeat(400),
  "'; DROP TABLE transactions;--",
);

const text = fc.oneof(
  { weight: 4, arbitrary: fc.string({ unit: "binary", maxLength: 80 }) },
  { weight: 3, arbitrary: fc.string({ unit: "grapheme", maxLength: 80 }) },
  { weight: 3, arbitrary: edgeString },
);

/** Any value a JSON body can decode to, including keys that shadow methods. */
const hostileObject = fc.dictionary(
  fc.oneof(edgeString, fc.string({ maxLength: 10 })),
  fc.jsonValue({ maxDepth: 2 }),
  { maxKeys: 6, noNullPrototype: true },
);
const json = fc.oneof(
  fc.jsonValue({ maxDepth: 3 }),
  hostileObject,
  text,
  fc.constant(undefined),
);

const phoneLike = fc.oneof(
  text,
  fc
    .tuple(
      fc.constantFrom("", "+", "00", "0", " +"),
      fc.constantFrom("237", "233", "254", "225", "221", "229", "263", ""),
      fc.array(fc.constantFrom(..."0123456789 -()."), { maxLength: 16 }),
    )
    .map(([prefix, country, rest]) => `${prefix}${country}${rest.join("")}`),
);

const provider = fc.oneof(
  fc.constantFrom("mtn", "airtel", "orange", " MTN ", "vodafone"),
  text,
);

/** Strings an HTTP header can carry (Node decodes headers as latin1). */
const headerText = fc.oneof(
  fc
    .array(fc.integer({ min: 0x20, max: 0xff }), { maxLength: 80 })
    .map((codes) => String.fromCharCode(...codes)),
  // Exactly digest-sized: gets past any length check.
  fc
    .array(fc.integer({ min: 0x20, max: 0xff }), {
      minLength: 64,
      maxLength: 64,
    })
    .map((codes) => String.fromCharCode(...codes)),
);

// ---------------------------------------------------------------------------
// Assertions
// ---------------------------------------------------------------------------

const CRASHES = [TypeError, RangeError, ReferenceError, EvalError];

/**
 * Runs `parse`, returning its value or `undefined` for a deliberate
 * validation error. Anything that looks like a crash is rethrown.
 */
function parsedOrRejected<T>(parse: () => T): T | undefined {
  try {
    return parse();
  } catch (error) {
    const isCrash =
      !(error instanceof Error) ||
      CRASHES.some((type) => error instanceof type);
    if (isCrash) throw error;
    const detail =
      error instanceof ZodError ? error.issues.length : error.message.length;
    expect(detail).toBeGreaterThan(0);
    return undefined;
  }
}

function fuzz<Ts extends [unknown, ...unknown[]]>(
  arbitraries: { [K in keyof Ts]: fc.Arbitrary<Ts[K]> },
  predicate: (...args: Ts) => void,
  params: fc.Parameters<Ts> = {},
): void {
  fc.assert(
    fc.property(...arbitraries, (...args: Ts) => predicate(...args)),
    {
      numRuns: NUM_RUNS,
      // A pathological input (e.g. ReDoS) fails instead of hanging CI.
      interruptAfterTimeLimit: 4 * SUITE_BUDGET_MS,
      markInterruptAsFailure: true,
      ...params,
    } as fc.Parameters<Ts>,
  );
}

/**
 * Fails the surrounding describe block when it exceeds the time budget.
 * Measured in CPU time so a busy CI machine does not cause false alarms.
 */
function enforceTimeBudget(): void {
  let start: NodeJS.CpuUsage;
  beforeAll(() => {
    start = process.cpuUsage();
  });
  afterAll(() => {
    const { user, system } = process.cpuUsage(start);
    expect((user + system) / 1_000).toBeLessThan(SUITE_BUDGET_MS);
  });
}

// ---------------------------------------------------------------------------
// Suites
// ---------------------------------------------------------------------------

describe("Fuzz: webhook payload parsers", () => {
  enforceTimeBudget();

  const validPayload = {
    version: "1.0.0",
    event_id: "evt-1",
    event_type: "transaction.completed",
    timestamp: "2026-01-01T00:00:00.000Z",
    transaction_id: "tx-1",
    reference_number: "REF-1",
    transaction_type: "deposit",
    amount: "100",
    currency: "XAF",
    phone_number: "+237670000000",
    provider: "mtn",
    stellar_address: "GABC",
    status: "completed",
    created_at: "2026-01-01T00:00:00.000Z",
  };

  it("accepts the unmodified payload", () => {
    expect(parseWebhookPayload(validPayload)).toEqual(validPayload);
  });

  it("parseWebhookPayload handles arbitrary JSON", () => {
    fuzz([json], (payload) => {
      parsedOrRejected(() => parseWebhookPayload(payload));
    });
  });

  it("parseWebhookPayload handles a valid payload with corrupted fields", () => {
    fuzz(
      [
        fc.constantFrom(...Object.keys(validPayload)),
        json,
        fc.constantFrom("1.0.0", "v1", "2.0.0", "v2"),
      ],
      (field, value, version) => {
        const parsed = parsedOrRejected(() =>
          parseWebhookPayload({ ...validPayload, version, [field]: value }),
        );
        if (parsed) {
          expect(["deposit", "withdraw"]).toContain(parsed.transaction_type);
          expect(parsed.amount.length).toBeGreaterThan(0);
        }
      },
    );
  });

  it("parseOrangeCiXml never throws on malformed XML", () => {
    const tag = fc.constantFrom(
      "notification",
      "OrangeMoneyNotification",
      "transactionId",
      "clientReference",
      "status",
      "amount",
      "toString",
    );
    const node = fc
      .tuple(tag, text, fc.boolean())
      .map(
        ([name, body, closed]) =>
          `<${name}>${body}${closed ? `</${name}>` : ""}`,
      );
    const xml = fc.oneof(
      text,
      fc.array(node, { maxLength: 6 }).map((nodes) => nodes.join("")),
      fc
        .array(node, { maxLength: 6 })
        .map((nodes) => `<notification>${nodes.join("")}</notification>`),
    );

    fuzz([xml], (body) => {
      const result = parseOrangeCiXml(body);
      if (result.success) {
        expect(result.data.transactionId).not.toBe("");
        expect(result.data.clientReference).not.toBe("");
      } else {
        expect(result.error).not.toBe("");
      }
    });
  });

  it("status and error-code mappers always resolve to a known value", () => {
    fuzz([text, json, provider], (status, code, name) => {
      expect(["completed", "failed", "cancelled"]).toContain(
        mapOrangeCiStatus(status),
      );
      const message = mapProviderError(code as string, name as "mtn");
      expect(typeof message).toBe("string");
      expect(message).not.toBe("");
    });
  });
});

describe("Fuzz: webhook signature verification", () => {
  enforceTimeBudget();

  const publicKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
    .publicKey.export({ type: "spki", format: "pem" })
    .toString();

  it("never accepts or crashes on a forged signature header", () => {
    fuzz([text, headerText, headerText], (payload, signature, timestamp) => {
      const body = Buffer.from(payload);
      for (const header of [signature, `sha256=${signature}`]) {
        expect(verifyMpesaCallbackHmac(body, header, "secret")).toBe(false);
        expect(verifyWaveWebhookSignature(payload, header, "secret")).toBe(
          false,
        );
        expect(
          verifyWebhookSignature(payload, header, timestamp, "secret"),
        ).toBe(false);
      }
      expect(verifyMpesaCallbackSignature(body, signature, publicKey)).toBe(
        false,
      );
      expect(
        compareWaveSignatures(
          signature,
          computeWaveExpectedSignature(timestamp, payload, "secret"),
        ),
      ).toBe(false);
    });
  });

  it("round-trips genuine signatures for any payload", () => {
    fuzz([text, fc.string({ minLength: 1 })], (payload, secret) => {
      const headers = createWebhookSignature(payload, secret);
      expect(
        verifyWebhookSignature(
          payload,
          headers["X-Signature"],
          headers["X-Signature-Timestamp"],
          secret,
        ),
      ).toBe(true);
    });
  });

  it("safeCompare agrees with byte equality", () => {
    fuzz([text, text], (a, b) => {
      expect(safeCompare(a, a)).toBe(true);
      expect(safeCompare(a, b)).toBe(Buffer.from(a).equals(Buffer.from(b)));
    });
  });

  it("parses signature and timestamp headers without throwing", () => {
    const header = fc.oneof(
      headerText,
      fc.tuple(headerText, headerText).map(([t, v1]) => `t=${t},v1=${v1}`),
    );
    fuzz([header], (raw) => {
      const parsed = parseWaveSignatureHeader(raw);
      if (parsed) {
        expect(parsed.timestamp).not.toBe("");
        expect(parsed.v1).not.toBe("");
        expect(typeof isWaveTimestampFresh(parsed.timestamp)).toBe("boolean");
      }
      const timestamp = parseMpesaCallbackTimestamp(raw);
      expect(timestamp === null || !Number.isNaN(timestamp)).toBe(true);
    });
  });
});

describe("Fuzz: pagination cursor decoders", () => {
  enforceTimeBudget();

  const encoded = fc.oneof(
    text,
    text.map((raw) => Buffer.from(raw).toString("base64url")),
    fc
      .tuple(text, text)
      .map(([date, id]) => Buffer.from(`${date}|${id}`).toString("base64url")),
    json.map((value) =>
      Buffer.from(JSON.stringify(value) ?? "").toString("base64url"),
    ),
  );

  it("decodeCursor returns a usable position or a validation error", () => {
    fuzz([fc.oneof(encoded, json)], (cursor) => {
      const decoded = parsedOrRejected(() => decodeCursor(cursor as string));
      if (decoded) {
        expect(Number.isNaN(Date.parse(decoded.created_at))).toBe(false);
        expect(decoded.id).not.toBe("");
      }
    });
  });

  it("decodeLedgerEntryCursor returns a value or a validation error", () => {
    fuzz([fc.oneof(encoded, json)], (cursor) => {
      parsedOrRejected(() => decodeLedgerEntryCursor(cursor as string));
    });
  });

  it("round-trips every valid position", () => {
    fuzz([fc.date({ noInvalidDate: true }), fc.uuid()], (date, id) => {
      const position = { created_at: date.toISOString(), id };
      expect(decodeCursor(encodeCursor(position))).toEqual(position);
    });
  });
});

describe("Fuzz: MSISDN validators", () => {
  enforceTimeBudget();

  it("validatePhoneNumber only reports well-formed E.164 as valid", () => {
    fuzz([fc.oneof(phoneLike, json)], (input) => {
      const result = validatePhoneNumber(input as string);
      if (result.isValid) expect(result.e164).toMatch(/^\+[1-9]\d{6,14}$/);
    });
  });

  it("formatters return a string or a validation error", () => {
    fuzz(
      [
        fc.oneof(phoneLike, json),
        fc.oneof(provider, json),
        fc.constantFrom(...CEMAC_WAEMU_REGIONS),
      ],
      (phone, name, region) => {
        const input = phone as string;
        const outputs = [
          parsedOrRejected(() => formatPhoneNumber(input)),
          parsedOrRejected(() => formatPhoneForProvider(input, name as string)),
          parsedOrRejected(() => normalizeCemacWaemuE164(input, region)),
        ];
        for (const output of outputs) {
          if (output !== undefined) expect(output).toMatch(/^\+?\d+$/);
        }
      },
    );
  });

  it("provider matching always explains a rejection", () => {
    fuzz(
      [fc.oneof(phoneLike, json), fc.oneof(provider, json)],
      (phone, name) => {
        const result = validatePhoneProviderMatch(
          phone as string,
          name as string,
        );
        if (!result.valid) expect(result.error).toBeTruthy();
        const detected = detectProvider(phone as string);
        expect(detected === null || typeof detected === "string").toBe(true);
      },
    );
  });

  it("telco-specific normalizers only emit digits", () => {
    fuzz([phoneLike, json], (phone, raw) => {
      expect(normalizeMoovMsisdn(phone)).toMatch(/^\d*$/);
      expect(typeof validateMsisdn(phone)).toBe("boolean");
      expect(normalizeKenyanMsisdn(raw) ?? "254700000000").toMatch(
        /^254[17]\d{8}$/,
      );
      expect(normalizeBillReference(raw)).toMatch(/^[A-Z0-9]*$/);
    });
  });
});

describe("Fuzz: currency and amount validators", () => {
  enforceTimeBudget();

  const amountLike = fc.oneof(
    text,
    fc.double(),
    fc.double().map(String),
    fc.constantFrom("1,000.50", "1.000,50", "XAF 5 000", "-0", "1e21"),
  );

  it("normalizeEcoCashCurrency resolves to USD, ZIG or an error", () => {
    const currency = fc.oneof(fc.constantFrom("usd", " ZiG ", "ZWL"), json);
    fuzz([currency], (input) => {
      const result = parsedOrRejected(() =>
        normalizeEcoCashCurrency(input as string),
      );
      if (result !== undefined) expect(["USD", "ZIG"]).toContain(result);
    });
  });

  it("EcoCash request schemas only let positive finite amounts through", () => {
    const request = fc.oneof(
      json,
      fc.record(
        {
          phoneNumber: fc.oneof(fc.constant("+263771234567"), phoneLike),
          amount: fc.oneof(amountLike, json),
          currency: fc.oneof(fc.constantFrom("USD", "zig"), json),
        },
        { requiredKeys: [], noNullPrototype: true },
      ),
    );
    fuzz([request], (input) => {
      for (const validate of [
        validateEcoCashPayment,
        validateEcoCashDisbursement,
      ]) {
        const parsed = parsedOrRejected(() => validate(input));
        if (parsed) {
          expect(Number.isFinite(parsed.amount)).toBe(true);
          expect(parsed.amount).toBeGreaterThan(0);
        }
      }
    });
  });

  it("amount normalizers never return NaN", () => {
    fuzz([amountLike], (input) => {
      expect(normalizeAmount(input)).not.toContain("NaN");
      const limit = validateDepositLimits(Number(input), {
        min_amount: 1,
        max_amount: 100,
      });
      if (limit === null) {
        expect(Number(input)).toBeGreaterThanOrEqual(1);
        expect(Number(input)).toBeLessThanOrEqual(100);
      }
    });
  });

  it("parseFormattedCurrency returns a number or a validation error", () => {
    const currency = fc.oneof(
      fc.constantFrom("XAF", "GHS", "NGN", "USD"),
      text,
    );
    fuzz([fc.oneof(amountLike.map(String), json), currency], (input, code) => {
      const parsed = parsedOrRejected(() =>
        PrecisionValidator.parseFormattedCurrency(input as string, code),
      );
      if (parsed !== undefined) expect(Number.isNaN(parsed)).toBe(false);
    });
  });

  it("parseProviderFees drops every invalid rate", () => {
    const config = fc.oneof(
      text,
      json.map((value) => JSON.stringify(value) ?? ""),
      fc.json(),
    );
    fuzz([config], (raw) => {
      for (const rates of Object.values(parseProviderFees(raw) ?? {})) {
        for (const rate of Object.values(rates)) {
          expect(rate).toBeGreaterThanOrEqual(0);
        }
      }
    });
  });
});

describe("Fuzz: remaining request validators", () => {
  enforceTimeBudget();

  it("return a verdict or a validation error for arbitrary JSON", () => {
    fuzz([json, json], (a, b) => {
      parsedOrRejected(() => parseStatusFilter(a as string));
      for (const result of [
        validateMemo(a as string, b),
        validateCountryCode(a as string),
        validatePassportNumber(a as string, b as string),
      ]) {
        expect(typeof result.valid).toBe("boolean");
        if (!result.valid) expect(result.error).toBeTruthy();
      }
    });
  });

  it("validateCemacRib handles arbitrary account and country values", () => {
    const rib = fc.oneof(
      text,
      fc
        .array(fc.constantFrom(..."0123456789"), {
          minLength: 23,
          maxLength: 23,
        })
        .map((d) => d.join("")),
    );
    fuzz(
      [rib, fc.oneof(fc.constantFrom("CM", "GA"), text)],
      (value, country) => {
        const result = validateCemacRib(value, country);
        if (!result.valid) expect(result.error).toBeTruthy();
      },
    );
  });
});
