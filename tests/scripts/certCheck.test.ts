import fs from "fs";
import path from "path";
import { describe, it, expect, jest } from "@jest/globals";
import {
  CertResult,
  checkCertificateWithRetry,
  exitCodeFor,
  inspectCertificate,
  parseDomainConfig,
  sendAlerts,
  summarizeResults,
  EXIT_EXPIRING,
  EXIT_OK,
  EXIT_UNVERIFIED,
} from "../../scripts/cert_check";

function ok(domain: string, daysRemaining: number): CertResult {
  return {
    domain,
    valid: daysRemaining > 0,
    daysRemaining,
    expiresAt: "2030-01-01T00:00:00.000Z",
    issuer: "Test CA",
    error: null,
  };
}

function failed(domain: string, error = "getaddrinfo ENOTFOUND"): CertResult {
  return {
    domain,
    valid: false,
    daysRemaining: null,
    expiresAt: null,
    issuer: null,
    error,
  };
}

describe("scripts/cert_check", () => {
  describe("summarizeResults", () => {
    it("names the expiring domains instead of leaving the list empty", () => {
      const summary = summarizeResults(
        [ok("api.example.com", 90), ok("pay.example.com", 12)],
        30,
      );

      expect(summary.domains).toEqual(["api.example.com", "pay.example.com"]);
      expect(summary.expiringDomains).toEqual(["pay.example.com"]);
      expect(summary.unreachableDomains).toEqual([]);
      expect(exitCodeFor(summary)).toBe(EXIT_EXPIRING);
    });

    it("treats a certificate exactly at the threshold and expired ones as expiring", () => {
      const summary = summarizeResults(
        [ok("edge.example.com", 30), ok("old.example.com", -3)],
        30,
      );

      expect(summary.expiringDomains).toEqual([
        "edge.example.com",
        "old.example.com",
      ]);
    });

    it("keeps unreachable domains separate from expiring ones", () => {
      const summary = summarizeResults(
        [ok("api.example.com", 90), failed("down.example.com")],
        30,
      );

      expect(summary.expiringDomains).toEqual([]);
      expect(summary.unreachableDomains).toEqual(["down.example.com"]);
      expect(exitCodeFor(summary)).toBe(EXIT_UNVERIFIED);
    });

    it("reports expiring certificates first when both problems are present", () => {
      const summary = summarizeResults(
        [ok("pay.example.com", 5), failed("down.example.com")],
        30,
      );

      expect(summary.expiringDomains).toEqual(["pay.example.com"]);
      expect(summary.unreachableDomains).toEqual(["down.example.com"]);
      expect(exitCodeFor(summary)).toBe(EXIT_EXPIRING);
    });

    it("exits 0 when every certificate is outside the threshold", () => {
      const summary = summarizeResults([ok("api.example.com", 90)], 30);

      expect(exitCodeFor(summary)).toBe(EXIT_OK);
    });
  });

  describe("alert threshold", () => {
    it("alerts at 14 days or less and only warns above that", () => {
      const summary = summarizeResults(
        [
          ok("soon.example.com", 15),
          ok("edge.example.com", 14),
          ok("old.example.com", -1),
          failed("down.example.com"),
        ],
        30,
      );

      expect(summary.alertThresholdDays).toBe(14);
      expect(summary.expiringDomains).toContain("soon.example.com");
      expect(summary.alertDomains).toEqual([
        "edge.example.com",
        "old.example.com",
      ]);
      expect(exitCodeFor(summary)).toBe(EXIT_EXPIRING);
    });

    it("accepts a custom alert threshold", () => {
      const summary = summarizeResults(
        [ok("api.example.com", 10)],
        30,
        new Date(),
        7,
      );

      expect(summary.alertDomains).toEqual([]);
      expect(summary.expiringDomains).toEqual(["api.example.com"]);
    });

    it("never alerts above a renewal threshold lower than 14 days", () => {
      const summary = summarizeResults([ok("api.example.com", 10)], 7);

      expect(summary.alertDomains).toEqual([]);
      expect(exitCodeFor(summary)).toBe(EXIT_OK);
    });
  });

  describe("inspectCertificate", () => {
    const now = new Date("2026-01-01T00:00:00Z");
    const cert = (valid_to: string) =>
      ({ valid_to, issuer: { O: "Test CA" } }) as Parameters<
        typeof inspectCertificate
      >[1];

    it("computes the days remaining from valid_to", () => {
      expect(
        inspectCertificate(
          "api.example.com",
          cert("Jan 15 00:00:00 2026 GMT"),
          now,
        ),
      ).toEqual({
        domain: "api.example.com",
        valid: true,
        daysRemaining: 14,
        expiresAt: "2026-01-15T00:00:00.000Z",
        issuer: "Test CA",
        error: null,
      });
    });

    it("treats a certificate in its last hours as valid with 0 days left", () => {
      const result = inspectCertificate(
        "api.example.com",
        cert("Jan  1 06:00:00 2026 GMT"),
        now,
      );

      expect(result).toMatchObject({ valid: true, daysRemaining: 0 });
    });

    it("marks an expired certificate as invalid", () => {
      const result = inspectCertificate(
        "api.example.com",
        cert("Dec 31 00:00:00 2025 GMT"),
        now,
      );

      expect(result).toMatchObject({ valid: false, daysRemaining: -1 });
    });

    it("reports a missing or unreadable expiry as an error", () => {
      expect(inspectCertificate("a.example.com", null, now).error).toMatch(
        /No certificate/,
      );
      const unreadable = inspectCertificate(
        "a.example.com",
        cert("not a date"),
        now,
      );
      expect(unreadable.error).toMatch(/Unreadable/);
      expect(exitCodeFor(summarizeResults([unreadable], 30))).toBe(
        EXIT_UNVERIFIED,
      );
    });
  });

  describe("parseDomainConfig", () => {
    it("accepts the committed config/cert_domains.json", () => {
      const config = JSON.parse(
        fs.readFileSync(
          path.resolve(__dirname, "../../config/cert_domains.json"),
          "utf-8",
        ),
      );

      expect(parseDomainConfig(config)).toEqual(config.domains);
    });

    it("accepts a host with a port", () => {
      expect(parseDomainConfig({ domains: ["api.example.com:8443"] })).toEqual([
        "api.example.com:8443",
      ]);
    });

    it.each([
      ["no domains key", {}],
      ["an empty list", { domains: [] }],
      ["a string instead of a list", { domains: "api.example.com" }],
      ["a URL", { domains: ["https://api.example.com"] }],
      ["a path", { domains: ["api.example.com/health"] }],
      ["a non-string", { domains: [42] }],
      ["a duplicate", { domains: ["a.example.com", "a.example.com"] }],
      ["null", null],
    ])("rejects %s", (_name, config) => {
      expect(() => parseDomainConfig(config)).toThrow();
    });
  });

  describe("sendAlerts", () => {
    const env = {
      PAGERDUTY_INTEGRATION_KEY: "pd-key",
      SLACK_WEBHOOK_URL: "https://hooks.slack.test/abc",
    };
    const mockPost = () =>
      jest
        .fn<(url: string, body: unknown) => Promise<void>>()
        .mockResolvedValue(undefined);

    it("opens one PagerDuty incident per domain and posts one Slack message", async () => {
      const post = mockPost();
      const summary = summarizeResults(
        [
          ok("pay.example.com", 10),
          ok("old.example.com", -2),
          ok("later.example.com", 20),
        ],
        30,
      );

      const outcomes = await sendAlerts(summary, env, post);

      expect(outcomes).toEqual([
        { channel: "pagerduty", error: null },
        { channel: "slack", error: null },
      ]);
      expect(post).toHaveBeenCalledTimes(3);
      expect(post.mock.calls[0][1]).toMatchObject({
        routing_key: "pd-key",
        event_action: "trigger",
        dedup_key: "ssl-cert-expiry:pay.example.com",
        payload: { severity: "error", source: "pay.example.com" },
      });
      expect(post.mock.calls[1][1]).toMatchObject({
        dedup_key: "ssl-cert-expiry:old.example.com",
        payload: { severity: "critical" },
      });

      const [slackUrl, slackBody] = post.mock.calls[2];
      expect(slackUrl).toBe(env.SLACK_WEBHOOK_URL);
      const { text } = slackBody as { text: string };
      expect(text).toContain("pay.example.com");
      expect(text).toContain("old.example.com");
      expect(text).not.toContain("later.example.com");
    });

    it("sends nothing when no certificate is within the alert threshold", async () => {
      const post = mockPost();
      const summary = summarizeResults([ok("api.example.com", 20)], 30);

      expect(await sendAlerts(summary, env, post)).toEqual([]);
      expect(post).not.toHaveBeenCalled();
    });

    it("sends nothing when no channel is configured", async () => {
      const post = mockPost();
      const summary = summarizeResults([ok("api.example.com", 3)], 30);

      expect(await sendAlerts(summary, {}, post)).toEqual([]);
      expect(post).not.toHaveBeenCalled();
    });

    it("still posts to Slack when PagerDuty fails", async () => {
      const post = mockPost().mockRejectedValueOnce(new Error("HTTP 500"));
      const summary = summarizeResults([ok("api.example.com", 3)], 30);

      expect(await sendAlerts(summary, env, post)).toEqual([
        { channel: "pagerduty", error: "HTTP 500" },
        { channel: "slack", error: null },
      ]);
    });
  });

  describe("checkCertificateWithRetry", () => {
    it("retries a transient connection error and returns the later success", async () => {
      const check = jest
        .fn<(domain: string) => Promise<CertResult>>()
        .mockResolvedValueOnce(failed("api.example.com", "ECONNRESET"))
        .mockResolvedValueOnce(ok("api.example.com", 60));

      const result = await checkCertificateWithRetry(
        "api.example.com",
        3,
        check,
        0,
      );

      expect(result.error).toBeNull();
      expect(result.daysRemaining).toBe(60);
      expect(check).toHaveBeenCalledTimes(2);
    });

    it("gives up after the configured attempts and returns the error", async () => {
      const check = jest
        .fn<(domain: string) => Promise<CertResult>>()
        .mockResolvedValue(failed("down.example.com", "ETIMEDOUT"));

      const result = await checkCertificateWithRetry(
        "down.example.com",
        3,
        check,
        0,
      );

      expect(result.error).toBe("ETIMEDOUT");
      expect(check).toHaveBeenCalledTimes(3);
    });

    it("does not re-check a certificate that was read successfully", async () => {
      const check = jest
        .fn<(domain: string) => Promise<CertResult>>()
        .mockResolvedValue(ok("api.example.com", 5));

      await checkCertificateWithRetry("api.example.com", 3, check, 0);

      expect(check).toHaveBeenCalledTimes(1);
    });
  });
});
