/**
 * Delivery-time enforcement of the outgoing-webhook SSRF guard.
 *
 * Registration-time validation can be bypassed by a URL that was stored
 * before the guard existed (or by a direct DB write), so every path that
 * actually opens a socket re-validates the destination first. These tests
 * prove the request is never attempted for a private destination.
 */
const mockFindByUserId = jest.fn();
const mockInsertDeliveryLog = jest.fn();
const mockFindById = jest.fn();

jest.mock("../../src/models/merchantWebhook", () => ({
  MerchantWebhookModel: jest.fn().mockImplementation(() => ({
    findByUserId: (...args: unknown[]) => mockFindByUserId(...args),
    insertDeliveryLog: (...args: unknown[]) => mockInsertDeliveryLog(...args),
    findById: (...args: unknown[]) => mockFindById(...args),
    create: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
    getDeliveryLogs: jest.fn(),
  })),
}));

import http from "http";
import https from "https";
import { MerchantWebhookService } from "../../src/services/merchantWebhookService";
import {
  WebhookService,
  createSafeWebhookAgents,
  requestWithSafeWebhookAgents,
  type WebhookOutboxEntry,
  type WebhookOutboxModel,
} from "../../src/services/webhook";
import { WebhookDispatcherService } from "../../src/services/webhookService";
import { TransactionStatus } from "../../src/models/transaction";
import { SsrfBlockedError } from "../../src/security/ssrf";
import {
  createSsrfSafeLookup,
  isBlockedPrivateOrReservedIp,
  isPublicUnicastIp,
  resolvePublicUnicastAddresses,
} from "../../src/utils/networkSecurity";

const SECRET = "a-very-strong-webhook-secret";
const EVENT = "transaction.completed";

function buildTransaction() {
  return {
    id: "abc-123",
    amount: "10000",
    status: TransactionStatus.Completed,
    type: "deposit",
    reference_number: "TXN-SSRF-0001",
    phone_number: "+237670000000",
    provider: "mtn",
    stellar_address: `G${"A".repeat(55)}`,
  } as any;
}

const BLOCKED_URLS = [
  "http://169.254.169.254/latest/meta-data/",
  "http://127.0.0.1:9000/hook",
  "http://[::1]/hook",
  "http://10.0.0.5/hook",
  "http://billing.internal/hook",
  "http://user:pass@hooks.example.com/hook",
];

describe("MerchantWebhookService delivery-time SSRF guard", () => {
  let fetchMock: jest.Mock;
  let sleepMock: jest.Mock;
  let logger: { log: jest.Mock; warn: jest.Mock; error: jest.Mock };

  beforeEach(() => {
    fetchMock = jest
      .fn()
      .mockResolvedValue({ ok: true, status: 200, text: async () => "" });
    sleepMock = jest.fn().mockResolvedValue(undefined);
    logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    mockFindByUserId.mockReset();
    mockInsertDeliveryLog.mockReset().mockImplementation(async (entry) => ({
      id: "log-1",
      createdAt: new Date(),
      ...entry,
    }));
    mockFindById.mockReset();
  });

  function service(): MerchantWebhookService {
    return new MerchantWebhookService(fetchMock as unknown as typeof fetch, {
      sleep: sleepMock as unknown as () => Promise<void>,
      logger,
      maxAttempts: 3,
      baseDelayMs: 1,
    });
  }

  it.each(BLOCKED_URLS)(
    "never calls fetch for %s and records a permanent failure",
    async (url) => {
      mockFindByUserId.mockResolvedValue([
        {
          id: "wh-1",
          userId: "user-1",
          url,
          secret: SECRET,
          isActive: true,
          events: [EVENT],
        },
      ]);

      await service().dispatchEvent("user-1", EVENT, { id: "abc-123" });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(sleepMock).not.toHaveBeenCalled(); // permanent → no retries
      expect(mockInsertDeliveryLog).toHaveBeenCalledWith(
        expect.objectContaining({
          webhookId: "wh-1",
          status: "failed",
          errorMessage: expect.stringMatching(/url /),
        }),
      );
    },
  );

  it("still delivers to a public destination", async () => {
    mockFindByUserId.mockResolvedValue([
      {
        id: "wh-1",
        userId: "user-1",
        url: "https://hooks.example.com/events",
        secret: SECRET,
        isActive: true,
        events: [EVENT],
      },
    ]);

    await service().dispatchEvent("user-1", EVENT, { id: "abc-123" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe("https://hooks.example.com/events");
  });

  it("blocks a test delivery to a private address", async () => {
    mockFindById.mockResolvedValue({
      id: "wh-1",
      userId: "user-1",
      url: "http://169.254.169.254/",
      secret: SECRET,
      isActive: true,
      events: [EVENT],
    });

    const { log } = await service().testWebhook("wh-1", "user-1");

    expect(fetchMock).not.toHaveBeenCalled();
    expect(log.status).toBe("failed");
    expect(log.errorMessage).toMatch(/private or reserved address/);
  });
});

describe("WebhookService delivery-time SSRF guard", () => {
  let fetchMock: jest.Mock;
  let logger: { log: jest.Mock; warn: jest.Mock; error: jest.Mock };

  beforeEach(() => {
    fetchMock = jest
      .fn()
      .mockResolvedValue({ ok: true, status: 200, text: async () => "" });
    logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  });

  function service(webhookUrl: string): WebhookService {
    return new WebhookService({
      fetchImpl: fetchMock as unknown as typeof fetch,
      webhookUrl,
      webhookSecret: "top-secret",
      logger,
      maxAttempts: 3,
    });
  }

  it.each(BLOCKED_URLS)(
    "skips transaction events for %s instead of requesting it",
    async (url) => {
      const result = await service(url).sendTransactionEvent(
        "transaction.completed",
        buildTransaction(),
      );

      expect(result.status).toBe("skipped");
      expect(result.attempts).toBe(0);
      expect(result.lastError).toMatch(/url /);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalled();
    },
  );

  it("skips flat transaction events for a private destination", async () => {
    const result = await service(
      "http://127.0.0.1:8080/hook",
    ).sendFlatTransactionEvent("transaction.failed", buildTransaction());

    expect(result.status).toBe("skipped");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails outbox entries whose destination is private without fetching", async () => {
    const entry: WebhookOutboxEntry = {
      id: "entry-1",
      eventType: EVENT,
      payload: {
        event: EVENT,
        timestamp: new Date().toISOString(),
        data: { id: "abc-123" },
      },
      status: "pending",
      attempts: 0,
      maxAttempts: 5,
      createdAt: new Date(),
    };
    const update = jest.fn().mockResolvedValue(undefined);
    const outbox: WebhookOutboxModel = {
      insert: jest.fn(),
      findNextToProcess: jest.fn().mockResolvedValue([entry]),
      update,
      delete: jest.fn(),
    };

    const result = await service("http://169.254.169.254/hook").processOutbox(
      outbox,
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toEqual({ processed: 0, failures: 1 });
    expect(update).toHaveBeenCalledWith(
      "entry-1",
      expect.objectContaining({
        errorMessage: expect.stringMatching(/private or reserved address/),
      }),
    );
  });
});

describe("SEP-31 receiving-anchor delivery SSRF guard", () => {
  const job = {
    callbackUrl: "http://10.0.0.9/anchor-callback",
    secret: SECRET,
    payload: {
      id: "sep31-1",
      status: "completed" as const,
      amount: "10.00",
      stellar_transaction_id: null,
      started_at: "2026-01-01T00:00:00.000Z",
    },
  };

  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    fetchSpy = jest
      .spyOn(globalThis, "fetch")
      .mockResolvedValue({ ok: true, status: 200 } as Response);
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it("refuses to call a private callback URL", async () => {
    await expect(new WebhookDispatcherService().deliver(job)).resolves.toBe(
      undefined,
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("still delivers to a public callback URL", async () => {
    await new WebhookDispatcherService().deliver({
      ...job,
      callbackUrl: "https://anchor.example/callback",
    });
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://anchor.example/callback",
      expect.anything(),
    );
  });
});

describe("networkSecurity IP validation helpers", () => {
  it.each([
    // Loopback 127.0.0.0/8
    "127.0.0.1",
    "127.255.255.254",
    // RFC 1918 private ranges
    "10.0.0.0",
    "10.255.255.255",
    "172.16.0.1",
    "172.31.255.254",
    "192.168.0.1",
    "192.168.255.255",
    // Link-local & cloud metadata 169.254.0.0/16
    "169.254.0.1",
    "169.254.169.254",
    // Other non-public IPv4 ranges
    "0.0.0.0",
    "100.64.0.1",
    "192.0.2.1",
    "198.18.0.1",
    "203.0.113.1",
    "224.0.0.1",
    "240.0.0.1",
    "255.255.255.255",
    // IPv6 unspecified, loopback, ULA, link-local, site-local, multicast, docs
    "::",
    "::1",
    "fc00::1",
    "fd12:3456:789a::1",
    "fe80::1",
    "fe80::1%eth0",
    "fec0::1",
    "ff02::1",
    "2001:db8::1",
    // Embedded / tunneled IPv4 in IPv6
    "::ffff:127.0.0.1",
    "::ffff:10.0.0.5",
    "::ffff:169.254.169.254",
    "::ffff:172.16.5.5",
    "::ffff:192.168.1.1",
    "64:ff9b::127.0.0.1",
    "2002:7f00:1::",
    "2001:0::1",
    // Invalid inputs fail closed
    "",
    "not-an-ip",
    "999.999.999.999",
  ])("blocks private, reserved, or invalid address %s", (ip) => {
    expect(isPublicUnicastIp(ip)).toBe(false);
    expect(isBlockedPrivateOrReservedIp(ip)).toBe(true);
  });

  it.each([
    "1.1.1.1",
    "8.8.8.8",
    "93.184.216.34",
    "172.15.255.255",
    "172.32.0.1",
    "192.167.255.255",
    "192.169.0.1",
    "2606:4700:4700::1111",
    "[2606:4700:4700::1111]",
    "::ffff:8.8.8.8",
  ])("allows public unicast address %s", (ip) => {
    expect(isPublicUnicastIp(ip)).toBe(true);
    expect(isBlockedPrivateOrReservedIp(ip)).toBe(false);
  });
});

describe("DNS rebinding protection and safe HTTP agents", () => {
  it("resolves hostnames when every A and AAAA record is public unicast", async () => {
    const records = await resolvePublicUnicastAddresses(
      "hooks.example.com",
      async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "2606:4700:4700::1111", family: 6 },
      ],
    );
    expect(records).toEqual([
      { address: "93.184.216.34", family: 4 },
      { address: "2606:4700:4700::1111", family: 6 },
    ]);
  });

  it("rejects mixed A/AAAA responses containing any private IP (DNS rebinding)", async () => {
    await expect(
      resolvePublicUnicastAddresses("rebind.example.com", async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "169.254.169.254", family: 4 },
      ]),
    ).rejects.toBeInstanceOf(SsrfBlockedError);

    await expect(
      resolvePublicUnicastAddresses("rebind-v6.example.com", async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "fd00::1", family: 6 },
      ]),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
  });

  it("fails closed when DNS resolution returns empty or throws", async () => {
    await expect(
      resolvePublicUnicastAddresses("empty.example.com", async () => []),
    ).rejects.toBeInstanceOf(SsrfBlockedError);

    await expect(
      resolvePublicUnicastAddresses("fail.example.com", async () => {
        throw new Error("ENOTFOUND");
      }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
  });

  it("createSsrfSafeLookup pins validated records and respects family/all options", (done) => {
    const lookup = createSsrfSafeLookup(async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "2606:4700:4700::1111", family: 6 },
    ]);

    lookup("hooks.example.com", { family: 6 }, (err, address, family) => {
      expect(err).toBeNull();
      expect(address).toBe("2606:4700:4700::1111");
      expect(family).toBe(6);

      lookup("hooks.example.com", { all: true }, (allErr, addresses) => {
        expect(allErr).toBeNull();
        expect(addresses).toEqual([
          { address: "93.184.216.34", family: 4 },
          { address: "2606:4700:4700::1111", family: 6 },
        ]);
        done();
      });
    });
  });

  it("createSsrfSafeLookup rejects rebinding to loopback or ULA", (done) => {
    const lookup = createSsrfSafeLookup(async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "fe80::1", family: 6 },
    ]);

    lookup("rebind.example.com", { family: 4 }, (err) => {
      expect(err).toBeInstanceOf(SsrfBlockedError);
      done();
    });
  });

  it("createSafeWebhookAgents returns DNS-checked http and https agents", () => {
    const agents = createSafeWebhookAgents(async () => [
      { address: "93.184.216.34", family: 4 },
    ]);
    expect(agents.httpAgent).toBeInstanceOf(http.Agent);
    expect(agents.httpsAgent).toBeInstanceOf(https.Agent);
    expect(typeof agents.httpAgent.options.lookup).toBe("function");
    expect(typeof agents.httpsAgent.options.lookup).toBe("function");
  });

  it("disables automatic HTTP redirects on outbound WebhookService fetch calls", async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValue({ ok: true, status: 200, text: async () => "" });
    const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const service = new WebhookService({
      fetchImpl: fetchMock as unknown as typeof fetch,
      webhookUrl: "https://hooks.example.com/events",
      webhookSecret: SECRET,
      logger,
      maxAttempts: 1,
    });

    await service.sendTransactionEvent(EVENT, buildTransaction());
    expect(fetchMock.mock.calls[0][1]).toEqual(
      expect.objectContaining({ redirect: "error" }),
    );

    await service.sendFlatTransactionEvent(EVENT, {
      ...buildTransaction(),
      referenceNumber: "TXN-SSRF-0001",
      phoneNumber: "+237670000000",
      stellarAddress: `G${"A".repeat(55)}`,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    });
    expect(fetchMock.mock.calls[1][1]).toEqual(
      expect.objectContaining({ redirect: "error" }),
    );

    const outbox: WebhookOutboxModel = {
      insert: jest.fn(),
      findNextToProcess: jest.fn().mockResolvedValue([
        {
          id: "entry-redirect",
          eventType: EVENT,
          payload: {
            event: EVENT,
            timestamp: new Date().toISOString(),
            data: { id: "abc-123" },
          },
          status: "pending",
          attempts: 0,
          maxAttempts: 3,
          createdAt: new Date(),
        },
      ]),
      update: jest.fn().mockResolvedValue(undefined),
      delete: jest.fn(),
    };

    await service.processOutbox(outbox);
    expect(fetchMock.mock.calls[2][1]).toEqual(
      expect.objectContaining({ redirect: "error" }),
    );
  });

  it("blocks 3xx redirects without following Location when using safe webhook agents", async () => {
    const internalHit = jest.fn();
    const internalServer = http.createServer((_req, res) => {
      internalHit();
      res.writeHead(200);
      res.end("secret-metadata");
    });
    const redirectServer = http.createServer((_req, res) => {
      const addr = internalServer.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      res.writeHead(302, { Location: `http://127.0.0.1:${port}/secret` });
      res.end();
    });

    await new Promise<void>((resolve) =>
      internalServer.listen(0, "127.0.0.1", resolve),
    );
    await new Promise<void>((resolve) =>
      redirectServer.listen(0, "127.0.0.1", resolve),
    );

    try {
      const addr = redirectServer.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const bypassAgent = {
        httpAgent: new http.Agent(),
        httpsAgent: new https.Agent(),
      };

      await expect(
        requestWithSafeWebhookAgents(
          `http://127.0.0.1:${port}/hook`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ test: true }),
          },
          bypassAgent,
        ),
      ).rejects.toThrow(/Redirect responses are blocked/);
      expect(internalHit).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) =>
        internalServer.close(() => resolve()),
      );
      await new Promise<void>((resolve) =>
        redirectServer.close(() => resolve()),
      );
    }
  });

  it("blocks agent-backed request at connect time when DNS rebinds to a private IP", async () => {
    const agents = createSafeWebhookAgents(async () => [
      { address: "127.0.0.1", family: 4 },
    ]);

    await expect(
      requestWithSafeWebhookAgents(
        "http://rebind.example.com/hook",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ test: true }),
        },
        agents,
      ),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
  });
});
