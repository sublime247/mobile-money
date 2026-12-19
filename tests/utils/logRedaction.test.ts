import {
  buildStructuredLogEntry,
  CIRCULAR_PLACEHOLDER,
  createPinoRedactionConfig,
  createRedactingSerializer,
  MAX_DEPTH_PLACEHOLDER,
  REDACTION_MAX_DEPTH,
  REDACTION_PLACEHOLDER,
  redactLogPayload,
  SENSITIVE_LOG_KEYS,
} from "../../src/services/structuredLogger";
import {
  createLoggerDefaults,
  DEFAULT_PINO_REDACTION_CONFIG,
  jsonFormat,
  prettyFormat,
  scrubLogOutput,
} from "../../src/utils/logger";

describe("Log Redaction Serializer (#2617)", () => {
  describe("recursive sensitive key redaction up to depth 5", () => {
    it("redacts all required sensitive fields with [REDACTED]", () => {
      const payload = {
        authorization: "Bearer secret-jwt-value",
        cookie: "sid=abc123; csrf=xyz789",
        secret: "top-secret-key",
        seed: "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        privateKey: "-----BEGIN PRIVATE KEY-----fake-----END PRIVATE KEY-----",
        pin: "4829",
        otp: 654321,
        token: "tok_live_12345",
        safeField: "visible-value",
      };

      const redacted = redactLogPayload(payload) as Record<string, unknown>;

      for (const key of SENSITIVE_LOG_KEYS) {
        expect(redacted[key]).toBe(REDACTION_PLACEHOLDER);
      }
      expect(redacted.safeField).toBe("visible-value");
    });

    it("redacts sensitive keys recursively up to depth 5", () => {
      const deepPayload = {
        l1: {
          l2: {
            l3: {
              l4: {
                l5: {
                  authorization: "Bearer nested-token",
                  privateKey: "priv-key-depth-5",
                  pin: 1234,
                  otp: "998877",
                  status: "ok",
                },
              },
            },
          },
        },
      };

      const redacted = redactLogPayload(deepPayload) as any;

      expect(REDACTION_MAX_DEPTH).toBe(5);
      expect(redacted.l1.l2.l3.l4.l5.authorization).toBe(REDACTION_PLACEHOLDER);
      expect(redacted.l1.l2.l3.l4.l5.privateKey).toBe(REDACTION_PLACEHOLDER);
      expect(redacted.l1.l2.l3.l4.l5.pin).toBe(REDACTION_PLACEHOLDER);
      expect(redacted.l1.l2.l3.l4.l5.otp).toBe(REDACTION_PLACEHOLDER);
      expect(redacted.l1.l2.l3.l4.l5.status).toBe("ok");
    });

    it("caps traversal beyond maxDepth without leaking deep secrets", () => {
      const tooDeep = {
        l1: {
          l2: {
            l3: {
              l4: {
                l5: {
                  l6: {
                    secret: "must-not-leak",
                  },
                },
              },
            },
          },
        },
      };

      const redacted = redactLogPayload(tooDeep, { maxDepth: 5 }) as any;
      expect(redacted.l1.l2.l3.l4.l5.l6).toBe(MAX_DEPTH_PLACEHOLDER);
      expect(JSON.stringify(redacted)).not.toContain("must-not-leak");
    });

    it("does not mutate the original payload", () => {
      const original = {
        headers: {
          authorization: "Bearer original-token",
          cookie: "session=original",
        },
        body: { pin: "9876", msisdn: "+254712345678" },
      };

      redactLogPayload(original);

      expect(original.headers.authorization).toBe("Bearer original-token");
      expect(original.headers.cookie).toBe("session=original");
      expect(original.body.pin).toBe("9876");
      expect(original.body.msisdn).toBe("+254712345678");
    });
  });

  describe("MSISDN and national ID masking in info/debug logs", () => {
    it("masks MSISDNs and national IDs in info and debug logs", () => {
      const payload = {
        customer: {
          msisdn: "+254712345678",
          phoneNumber: "+237677112233",
          nationalId: "CM-99887766",
          national_id: "12345678",
        },
      };

      const infoRedacted = redactLogPayload(payload, { level: "info" }) as any;
      const debugRedacted = redactLogPayload(payload, {
        level: "debug",
      }) as any;

      for (const result of [infoRedacted, debugRedacted]) {
        expect(result.customer.msisdn).toBe("+254*****678");
        expect(result.customer.phoneNumber).toBe("+237*****233");
        expect(result.customer.nationalId).toBe(REDACTION_PLACEHOLDER);
        expect(result.customer.national_id).toBe(REDACTION_PLACEHOLDER);
        expect(JSON.stringify(result)).not.toContain("+254712345678");
        expect(JSON.stringify(result)).not.toContain("CM-99887766");
      }
    });

    it("preserves explicitly hashed MSISDNs and national IDs", () => {
      const sha256Digest = "sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
      const rawHexHash = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

      const payload = {
        msisdn: sha256Digest,
        nationalId: "hmac:4f2c8b1e9a3d7f601122334455667788",
        msisdnHash: rawHexHash,
        national_id_hash: rawHexHash,
      };

      const redacted = redactLogPayload(payload, { level: "info" }) as Record<
        string,
        unknown
      >;

      expect(redacted.msisdn).toBe(sha256Digest);
      expect(redacted.nationalId).toBe("hmac:4f2c8b1e9a3d7f601122334455667788");
      expect(redacted.msisdnHash).toBe(rawHexHash);
      expect(redacted.national_id_hash).toBe(rawHexHash);

      const scrubbed = JSON.parse(scrubLogOutput(JSON.stringify(redacted)));
      expect(scrubbed.msisdn).toBe(sha256Digest);
      expect(scrubbed.msisdnHash).toBe(rawHexHash);
      expect(scrubbed.national_id_hash).toBe(rawHexHash);
    });
  });

  describe("circular-reference protection", () => {
    it("safely serializes circular Error objects without crashing", () => {
      const err = new Error(
        "Provider failure for +254712345678 with Bearer abcdef12345",
      ) as Error & {
        code?: string;
        cause?: unknown;
        token?: string;
        config?: Record<string, unknown>;
      };
      err.code = "ECONNRESET";
      err.token = "provider-secret-token";
      err.cause = err;
      err.config = {
        headers: {
          authorization: "Bearer axios-secret",
          cookie: "provider_session=123",
        },
      };
      err.config.self = err.config;

      const serialized = redactLogPayload(err) as any;

      expect(serialized.name).toBe("Error");
      expect(serialized.code).toBe("ECONNRESET");
      expect(serialized.token).toBe(REDACTION_PLACEHOLDER);
      expect(serialized.cause).toBe(CIRCULAR_PLACEHOLDER);
      expect(serialized.config.headers.authorization).toBe(
        REDACTION_PLACEHOLDER,
      );
      expect(serialized.config.headers.cookie).toBe(REDACTION_PLACEHOLDER);
      expect(serialized.config.self).toBe(CIRCULAR_PLACEHOLDER);
      expect(serialized.message).toContain("+254*****678");
      expect(serialized.message).toContain(`Bearer ${REDACTION_PLACEHOLDER}`);
      expect(() => JSON.stringify(serialized)).not.toThrow();
    });

    it("handles circular request/response references in buildStructuredLogEntry", () => {
      const req: Record<string, unknown> = {
        method: "POST",
        path: "/api/withdraw",
        headers: { authorization: "Bearer req-token" },
      };
      const res: Record<string, unknown> = { statusCode: 500, req };
      req.res = res;

      const entry = buildStructuredLogEntry("error", [
        "Request failed",
        { req },
      ]);
      const safe = redactLogPayload(entry) as any;

      expect(safe.req.headers.authorization).toBe(REDACTION_PLACEHOLDER);
      expect(safe.req.res.req).toBe(CIRCULAR_PLACEHOLDER);
      expect(() => JSON.stringify(safe)).not.toThrow();
    });
  });

  describe("nested request, error, and provider payloads", () => {
    it("redacts nested mobile-money provider payloads via Pino & Winston defaults", () => {
      const providerPayload = {
        provider: "mtn_momo",
        request: {
          headers: {
            Authorization: "Bearer mtn-access-token",
            Cookie: "momo_sid=secret-cookie",
            "X-Reference-Id": "ref-1001",
          },
          body: {
            payer: {
              partyIdType: "MSISDN",
              msisdn: "+256772123456",
              pin: "1357",
              otp: "849201",
              national_id: "UG-88221100",
            },
            credentials: {
              secret: "mtn-webhook-secret",
              seed: "SBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
              privateKey: "mtn-signing-private-key",
            },
          },
        },
      };

      const pinoSerializer = createRedactingSerializer();
      const pinoOut = pinoSerializer(providerPayload) as any;

      expect(pinoOut.request.headers.Authorization).toBe(REDACTION_PLACEHOLDER);
      expect(pinoOut.request.headers.Cookie).toBe(REDACTION_PLACEHOLDER);
      expect(pinoOut.request.headers["X-Reference-Id"]).toBe("ref-1001");
      expect(pinoOut.request.body.payer.msisdn).toBe("+256*****456");
      expect(pinoOut.request.body.payer.pin).toBe(REDACTION_PLACEHOLDER);
      expect(pinoOut.request.body.payer.otp).toBe(REDACTION_PLACEHOLDER);
      expect(pinoOut.request.body.payer.national_id).toBe(
        REDACTION_PLACEHOLDER,
      );
      expect(pinoOut.request.body.credentials.secret).toBe(
        REDACTION_PLACEHOLDER,
      );
      expect(pinoOut.request.body.credentials.seed).toBe(REDACTION_PLACEHOLDER);
      expect(pinoOut.request.body.credentials.privateKey).toBe(
        REDACTION_PLACEHOLDER,
      );

      // Verify Winston jsonFormat applies redaction defaults automatically
      const info: any = {
        level: "info",
        message: "Provider disbursement request",
        ...providerPayload,
      };
      const transformed = jsonFormat.transform(info);
      const line = transformed[Symbol.for("message")] as string;
      const parsed = JSON.parse(line);

      expect(parsed.request.headers.Authorization).toBe(REDACTION_PLACEHOLDER);
      expect(parsed.request.headers.Cookie).toBe(REDACTION_PLACEHOLDER);
      expect(parsed.request.body.payer.msisdn).toBe("+256*****456");
      expect(parsed.request.body.payer.pin).toBe(REDACTION_PLACEHOLDER);
      expect(parsed.request.body.payer.otp).toBe(REDACTION_PLACEHOLDER);
      expect(parsed.request.body.payer.national_id).toBe(REDACTION_PLACEHOLDER);
      expect(parsed.request.body.credentials.secret).toBe(
        REDACTION_PLACEHOLDER,
      );
      expect(line).not.toContain("mtn-access-token");
      expect(line).not.toContain("secret-cookie");
      expect(line).not.toContain("1357");
      expect(line).not.toContain("849201");
      expect(line).not.toContain("+256772123456");
      expect(line).not.toContain("UG-88221100");
    });

    it("exposes Pino-compatible redaction paths and serializers in logger defaults", () => {
      const defaults = createLoggerDefaults();
      const pinoConfig = createPinoRedactionConfig();

      expect(defaults.maxRedactionDepth).toBe(5);
      expect(DEFAULT_PINO_REDACTION_CONFIG.redact.censor).toBe(
        REDACTION_PLACEHOLDER,
      );
      expect(pinoConfig.redact.paths).toContain("authorization");
      expect(pinoConfig.redact.paths).toContain("*.*.*.*.*.token");
      expect(typeof pinoConfig.serializers.err).toBe("function");
      expect(typeof pinoConfig.serializers.req).toBe("function");

      const prettyOut = prettyFormat.transform({
        level: "debug",
        [Symbol.for("level")]: "debug",
        message: "Debug provider call",
        token: "secret-debug-token",
        msisdn: "+254700111222",
      } as any);
      const prettyLine = prettyOut[Symbol.for("message")] as string;
      expect(prettyLine).not.toContain("secret-debug-token");
      expect(prettyLine).not.toContain("+254700111222");
      expect(prettyLine).toContain("+254*****222");
    });
  });
});
