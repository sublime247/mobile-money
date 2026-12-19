import express from "express";
import request from "supertest";
import { requestId } from "../../middleware/requestId";
import { correlationIdMiddleware } from "../../middleware/correlationId";
import { requestContext } from "../../utils/logger";

const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Builds an app wired the same way as the real server
 * (`requestId` then `correlationIdMiddleware` - see `src/index.ts`), so
 * these tests exercise the two middlewares' actual composition, not just
 * each in isolation.
 */
function buildApp() {
  const app = express();
  app.use(requestId);
  app.use(correlationIdMiddleware);

  app.get("/test", (_req, res) => {
    const store = requestContext.getStore();
    res.status(200).json({
      storeRequestId: store?.request_id,
      storeCorrelationId: store?.correlation_id,
    });
  });

  app.get("/async-boundary", (_req, res) => {
    setTimeout(() => {
      const store = requestContext.getStore();
      res.status(200).json({ storeRequestId: store?.request_id });
    }, 0);
  });

  app.get("/after-await", async (_req, res) => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    const store = requestContext.getStore();
    res.status(200).json({ storeRequestId: store?.request_id });
  });

  app.get("/error", (_req, res) => {
    res.status(500).json({ error: "boom" });
  });

  return app;
}

describe("requestId + correlationId middleware composition", () => {
  test("generates a UUID v4 X-Request-ID when no header is supplied", async () => {
    const app = buildApp();
    const response = await request(app).get("/test");

    expect(response.headers["x-request-id"]).toMatch(UUID_V4_PATTERN);
  });

  test("echoes a safe caller-supplied X-Request-ID instead of generating a new one", async () => {
    const app = buildApp();
    const response = await request(app)
      .get("/test")
      .set("X-Request-ID", "client-supplied-id-123");

    expect(response.headers["x-request-id"]).toBe("client-supplied-id-123");
  });

  test("generates a new UUID when the incoming X-Request-ID contains unsafe characters", async () => {
    const app = buildApp();
    const response = await request(app)
      .get("/test")
      .set("X-Request-ID", "bad id; rm -rf / <script>");

    expect(response.headers["x-request-id"]).toMatch(UUID_V4_PATTERN);
    expect(response.headers["x-request-id"]).not.toContain(" ");
  });

  test("generates a new UUID when the incoming X-Request-ID is empty", async () => {
    const app = buildApp();
    const response = await request(app).get("/test").set("X-Request-ID", "");

    expect(response.headers["x-request-id"]).toMatch(UUID_V4_PATTERN);
  });

  test("echoes X-Request-ID on an error (5xx) response, not just on success", async () => {
    const app = buildApp();
    const response = await request(app).get("/error");

    expect(response.status).toBe(500);
    expect(response.headers["x-request-id"]).toMatch(UUID_V4_PATTERN);
  });

  test("injects request_id into the AsyncLocalStorage store for the request handler to read", async () => {
    const app = buildApp();
    const response = await request(app).get("/test");

    expect(response.body.storeRequestId).toBe(response.headers["x-request-id"]);
  });

  test("request_id and correlation_id coexist in the same store without clobbering each other", async () => {
    const app = buildApp();
    const response = await request(app)
      .get("/test")
      .set("X-Correlation-ID", "my-correlation-id");

    expect(response.body.storeRequestId).toBe(response.headers["x-request-id"]);
    expect(response.body.storeCorrelationId).toBe("my-correlation-id");
  });

  test("request_id survives a setTimeout async boundary", async () => {
    const app = buildApp();
    const response = await request(app).get("/async-boundary");

    expect(response.body.storeRequestId).toBe(response.headers["x-request-id"]);
    expect(response.body.storeRequestId).toMatch(UUID_V4_PATTERN);
  });

  test("request_id survives an await/Promise continuation", async () => {
    const app = buildApp();
    const response = await request(app).get("/after-await");

    expect(response.body.storeRequestId).toBe(response.headers["x-request-id"]);
  });

  test("two concurrent requests each keep their own request_id (no cross-request leakage)", async () => {
    const app = buildApp();
    const [first, second] = await Promise.all([
      request(app).get("/async-boundary"),
      request(app).get("/async-boundary"),
    ]);

    expect(first.body.storeRequestId).toBe(first.headers["x-request-id"]);
    expect(second.body.storeRequestId).toBe(second.headers["x-request-id"]);
    expect(first.body.storeRequestId).not.toBe(second.body.storeRequestId);
  });
});
