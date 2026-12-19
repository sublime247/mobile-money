/**
 * Integration test for security headers (issue 1976).
 * Verifies that helmet middleware correctly enforces:
 * - Strict-Transport-Security (HSTS) with max-age, includeSubDomains, and preload
 * - Content-Security-Policy (CSP) with strict directives
 * - X-Powered-By removal
 * - Other security headers (X-Frame-Options, X-Content-Type-Options, etc.)
 */
import express, { Express, Request, Response } from "express";
import request from "supertest";
import helmet from "helmet";
import {
  helmetOptions,
  permissionsPolicyMiddleware,
  reportToMiddleware,
} from "../src/config/express";
import {
  buildPermissionsPolicyHeader,
  createApiSecurityHeadersMiddleware,
  createInteractiveSecurityHeadersMiddleware,
} from "../src/middleware/securityHeaders";
import {
  renderSep24ExpiredSessionPage,
  renderSep24InteractivePage,
} from "../src/services/sep24InteractivePage";

function buildSecurityApp(): Express {
  const app = express();

  // Apply helmet with the configured options
  app.use(helmet(helmetOptions));

  // Apply additional security middleware
  app.use(permissionsPolicyMiddleware);
  app.use(reportToMiddleware);

  // Test endpoint
  app.get("/test", (req: Request, res: Response) => {
    res.json({ ok: true });
  });

  return app;
}

describe("Security Headers (Issue 1976)", () => {
  let app: Express;

  beforeAll(() => {
    app = buildSecurityApp();
  });

  describe("Strict-Transport-Security (HSTS)", () => {
    it("should set HSTS header with correct max-age", async () => {
      const res = await request(app).get("/test");
      expect(res.headers["strict-transport-security"]).toBeDefined();
      expect(res.headers["strict-transport-security"]).toContain(
        "max-age=63072000",
      );
    });

    it("should include includeSubDomains in HSTS", async () => {
      const res = await request(app).get("/test");
      expect(res.headers["strict-transport-security"]).toContain(
        "includeSubDomains",
      );
    });

    it("should include preload in HSTS", async () => {
      const res = await request(app).get("/test");
      expect(res.headers["strict-transport-security"]).toContain("preload");
    });
  });

  describe("Content-Security-Policy (CSP)", () => {
    it("should set CSP header", async () => {
      const res = await request(app).get("/test");
      expect(res.headers["content-security-policy"]).toBeDefined();
    });

    it("should enforce default-src 'none' in CSP", async () => {
      const res = await request(app).get("/test");
      expect(res.headers["content-security-policy"]).toContain(
        "default-src 'none'",
      );
    });

    it("should not allow unsafe-inline in CSP", async () => {
      const res = await request(app).get("/test");
      const csp = res.headers["content-security-policy"];
      expect(csp).not.toContain("unsafe-inline");
    });

    it("should not allow unsafe-eval in CSP", async () => {
      const res = await request(app).get("/test");
      const csp = res.headers["content-security-policy"];
      expect(csp).not.toContain("unsafe-eval");
    });

    it("should block frame ancestors in CSP", async () => {
      const res = await request(app).get("/test");
      expect(res.headers["content-security-policy"]).toContain(
        "frame-ancestors 'none'",
      );
    });
  });

  describe("X-Powered-By Header", () => {
    it("should remove X-Powered-By header", async () => {
      const res = await request(app).get("/test");
      expect(res.headers["x-powered-by"]).toBeUndefined();
    });
  });

  describe("X-Frame-Options", () => {
    it("should set X-Frame-Options to DENY", async () => {
      const res = await request(app).get("/test");
      expect(res.headers["x-frame-options"]).toBe("DENY");
    });
  });

  describe("X-Content-Type-Options", () => {
    it("should set X-Content-Type-Options to nosniff", async () => {
      const res = await request(app).get("/test");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
    });
  });

  describe("Referrer-Policy", () => {
    it("should set Referrer-Policy header", async () => {
      const res = await request(app).get("/test");
      expect(res.headers["referrer-policy"]).toBeDefined();
      expect(res.headers["referrer-policy"]).toBe(
        "strict-origin-when-cross-origin",
      );
    });
  });

  describe("Cross-Origin Policies", () => {
    it("should set Cross-Origin-Opener-Policy", async () => {
      const res = await request(app).get("/test");
      expect(res.headers["cross-origin-opener-policy"]).toBe("same-origin");
    });

    it("should set Cross-Origin-Resource-Policy", async () => {
      const res = await request(app).get("/test");
      expect(res.headers["cross-origin-resource-policy"]).toBe("same-origin");
    });

    it("should set Cross-Origin-Embedder-Policy", async () => {
      const res = await request(app).get("/test");
      expect(res.headers["cross-origin-embedder-policy"]).toBe("require-corp");
    });
  });

  describe("Permissions-Policy", () => {
    it("should set Permissions-Policy header", async () => {
      const res = await request(app).get("/test");
      expect(res.headers["permissions-policy"]).toBeDefined();
    });

    it("should restrict sensitive APIs in Permissions-Policy", async () => {
      const res = await request(app).get("/test");
      const policy = res.headers["permissions-policy"];
      expect(policy).toContain("camera=()");
      expect(policy).toContain("microphone=()");
      expect(policy).toContain("geolocation=()");
    });
  });

  describe("DNS Prefetch Control", () => {
    it("should disable DNS prefetching", async () => {
      const res = await request(app).get("/test");
      expect(res.headers["x-dns-prefetch-control"]).toBe("off");
    });
  });

  describe("HTTP Status Codes", () => {
    it("should return 200 OK for successful requests", async () => {
      const res = await request(app).get("/test");
      expect(res.status).toBe(200);
    });

    it("should return 404 for non-existent endpoints", async () => {
      const res = await request(app).get("/nonexistent");
      expect(res.status).toBe(404);
    });
  });
});

function parseCspHeader(header: string): Record<string, string[]> {
  return Object.fromEntries(
    header
      .split(";")
      .map((part) => part.trim().split(/\s+/))
      .filter(([directive]) => Boolean(directive))
      .map(([directive, ...sources]) => [directive, sources]),
  );
}

describe("Strict CSP Nonces & Permissions-Policy (Issue #2616)", () => {
  const originalAncestors = process.env.SEP24_FRAME_ANCESTORS;

  afterEach(() => {
    if (originalAncestors === undefined) {
      delete process.env.SEP24_FRAME_ANCESTORS;
    } else {
      process.env.SEP24_FRAME_ANCESTORS = originalAncestors;
    }
  });

  function buildFullApp(options?: {
    walletOrigins?: string[];
    cameraOverride?: string;
  }): Express {
    const testApp = express();

    testApp.use("/api", createApiSecurityHeadersMiddleware());
    testApp.get("/api/health", (_req: Request, res: Response) => {
      res.json({ status: "ok" });
    });

    const interactiveMiddleware = createInteractiveSecurityHeadersMiddleware({
      walletOrigins: options?.walletOrigins,
      permissionsPolicy: options?.cameraOverride
        ? { camera: options.cameraOverride }
        : undefined,
    });

    testApp.get(
      "/sep24/interactive/deposit",
      interactiveMiddleware,
      (_req: Request, res: Response) => {
        const nonce = String(res.locals.cspNonce);
        res.type("html").send(renderSep24InteractivePage({ nonce }));
      },
    );

    testApp.get(
      "/sep24/interactive/expired",
      interactiveMiddleware,
      (_req: Request, res: Response) => {
        const nonce = String(res.locals.cspNonce);
        res.type("html").send(
          renderSep24ExpiredSessionPage({
            transactionId: "tx-expired-123",
            renewUrl: "/sep24/interactive/renew/tx-expired-123",
            nonce,
          }),
        );
      },
    );

    return testApp;
  }

  describe("API routes", () => {
    it("enforces strict CSP and restrictive Permissions-Policy on API responses", async () => {
      const testApp = buildFullApp();
      const res = await request(testApp).get("/api/health");

      expect(res.status).toBe(200);
      const csp = parseCspHeader(res.headers["content-security-policy"]);
      expect(csp["default-src"]).toEqual(["'none'"]);
      expect(csp["script-src"]).toEqual(["'none'"]);
      expect(csp["frame-ancestors"]).toEqual(["'none'"]);
      expect(res.headers["content-security-policy"]).not.toContain(
        "unsafe-inline",
      );
      expect(res.headers["content-security-policy"]).not.toContain(
        "unsafe-eval",
      );

      const permissions = res.headers["permissions-policy"];
      expect(permissions).toContain("camera=()");
      expect(permissions).toContain("microphone=()");
      expect(permissions).toContain("geolocation=()");
    });
  });

  describe("SEP-24 interactive HTML routes", () => {
    it("generates a unique per-request CSP nonce and injects it into script and style tags", async () => {
      const testApp = buildFullApp();
      const first = await request(testApp).get("/sep24/interactive/deposit");
      const second = await request(testApp).get("/sep24/interactive/deposit");

      expect(first.status).toBe(200);
      expect(second.status).toBe(200);

      const firstCsp = parseCspHeader(first.headers["content-security-policy"]);
      const secondCsp = parseCspHeader(
        second.headers["content-security-policy"],
      );

      const firstNonceDirective = firstCsp["script-src"].find((src) =>
        src.startsWith("'nonce-"),
      );
      const secondNonceDirective = secondCsp["script-src"].find((src) =>
        src.startsWith("'nonce-"),
      );

      expect(firstNonceDirective).toBeDefined();
      expect(secondNonceDirective).toBeDefined();
      expect(firstNonceDirective).not.toBe(secondNonceDirective);

      const firstNonce = firstNonceDirective!.slice("'nonce-".length, -1);
      expect(firstCsp["style-src"]).toContain(firstNonceDirective);
      expect(first.text).toContain(`<script nonce="${firstNonce}">`);
      expect(first.text).toContain(`<style nonce="${firstNonce}">`);
      expect(first.headers["content-security-policy"]).not.toContain(
        "unsafe-inline",
      );
      expect(first.headers["content-security-policy"]).not.toContain(
        "unsafe-eval",
      );
    });

    it("injects the per-request nonce into expired session interactive HTML pages", async () => {
      const testApp = buildFullApp();
      const res = await request(testApp).get("/sep24/interactive/expired");

      expect(res.status).toBe(200);
      const csp = parseCspHeader(res.headers["content-security-policy"]);
      const nonceDirective = csp["style-src"].find((src) =>
        src.startsWith("'nonce-"),
      );
      expect(nonceDirective).toBeDefined();

      const nonce = nonceDirective!.slice("'nonce-".length, -1);
      expect(res.text).toContain(`<style nonce="${nonce}">`);
    });

    it("restricts frame-ancestors strictly to 'self' and configured HTTPS wallet origins", async () => {
      process.env.SEP24_FRAME_ANCESTORS =
        "https://wallet.stellar.org, https://app.lobstr.co, http://insecure.wallet.test, https://evil.test;default-src *";

      const testApp = buildFullApp();
      const res = await request(testApp).get("/sep24/interactive/deposit");
      const csp = parseCspHeader(res.headers["content-security-policy"]);

      expect(csp["frame-ancestors"]).toEqual([
        "'self'",
        "https://wallet.stellar.org",
        "https://app.lobstr.co",
      ]);
    });

    it("disables camera, microphone, and geolocation by default and supports explicit opt-in", async () => {
      const defaultApp = buildFullApp();
      const defaultRes = await request(defaultApp).get(
        "/sep24/interactive/deposit",
      );
      expect(defaultRes.headers["permissions-policy"]).toContain("camera=()");
      expect(defaultRes.headers["permissions-policy"]).toContain(
        "microphone=()",
      );
      expect(defaultRes.headers["permissions-policy"]).toContain(
        "geolocation=()",
      );

      const kycApp = buildFullApp({ cameraOverride: "self" });
      const kycRes = await request(kycApp).get("/sep24/interactive/deposit");
      expect(kycRes.headers["permissions-policy"]).toContain("camera=(self)");
      expect(kycRes.headers["permissions-policy"]).toContain("microphone=()");
      expect(kycRes.headers["permissions-policy"]).toContain("geolocation=()");

      expect(
        buildPermissionsPolicyHeader({
          geolocation: ["self", "https://kyc.example.com"],
        }),
      ).toContain('geolocation=(self "https://kyc.example.com")');
    });
  });
});
