import express from "express";
import request from "supertest";
import { correlationIdMiddleware } from "../../src/middleware/correlationId";
import { AppError, errorHandler } from "../../src/middleware/errorHandler";
import { requestId } from "../../src/middleware/requestId";
import { jsonFormat } from "../../src/utils/logger";
import {
  getCurrentCorrelationId,
  getCurrentRequestId,
  requestContext,
} from "../../src/utils/requestContext";

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function buildApp() {
  const app = express();
  // Mirrors the production chain in src/index.ts: trace context is created
  // before anything that can reject the request.
  app.use(requestId);
  app.use(correlationIdMiddleware);

  app.get("/ok", async (_req, res) => {
    // Cross a real async boundary to verify ALS propagation.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    res.json({
      requestId: getCurrentRequestId(),
      correlationId: getCurrentCorrelationId(),
      store: requestContext.getStore(),
    });
  });

  app.get("/client-error", (_req, _res) => {
    const err = new Error("bad request") as AppError;
    err.statusCode = 400;
    throw err;
  });

  app.get("/server-error", (_req, _res) => {
    throw new Error("unexpected failure");
  });

  app.use(errorHandler);
  return app;
}

describe("request correlation across HTTP, logs, and async boundaries", () => {
  it("generates a UUID v4 request ID when the header is missing", async () => {
    const response = await request(buildApp()).get("/ok");

    expect(response.headers["x-request-id"]).toMatch(UUID_V4);
    expect(response.body.requestId).toBe(response.headers["x-request-id"]);
    expect(response.body.correlationId).toMatch(UUID_V4);
  });

  it("replaces an unsafe incoming request ID with a UUID v4", async () => {
    const response = await request(buildApp())
      .get("/ok")
      .set("X-Request-ID", "<script>alert(1)</script>");

    expect(response.headers["x-request-id"]).toMatch(UUID_V4);
    expect(response.headers["x-request-id"]).not.toMatch(/<script>/);
    expect(response.body.requestId).toBe(response.headers["x-request-id"]);
  });

  it("echoes valid caller-supplied request and correlation IDs", async () => {
    const response = await request(buildApp())
      .get("/ok")
      .set("X-Request-ID", "req-abc-123")
      .set("X-Correlation-ID", "corr-xyz-789");

    expect(response.headers["x-request-id"]).toBe("req-abc-123");
    expect(response.headers["x-correlation-id"]).toBe("corr-xyz-789");
    expect(response.body.requestId).toBe("req-abc-123");
    expect(response.body.correlationId).toBe("corr-xyz-789");
  });

  it.each(["/client-error", "/server-error"])(
    "echoes the trace IDs on error responses from %s",
    async (path) => {
      const response = await request(buildApp())
        .get(path)
        .set("X-Request-ID", "req-error-1")
        .set("X-Correlation-ID", "corr-error-1");

      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(response.headers["x-request-id"]).toBe("req-error-1");
      expect(response.headers["x-correlation-id"]).toBe("corr-error-1");
    },
  );

  it("keeps both IDs in the ALS store across async boundaries", async () => {
    const response = await request(buildApp())
      .get("/ok")
      .set("X-Request-ID", "req-async-1")
      .set("X-Correlation-ID", "corr-async-1");

    expect(response.body.store).toMatchObject({
      requestId: "req-async-1",
      correlation_id: "corr-async-1",
      trace_id: "req-async-1",
    });
  });

  it("injects requestId into structured log records via the ALS mixin", () => {
    const transform = (
      jsonFormat as unknown as {
        transform: (info: Record<string, unknown>, opts: unknown) => Record<string, unknown>;
      }
    ).transform;

    const formatted = requestContext.run(
      {
        trace_id: "trace-1",
        requestId: "req-log-1",
        correlation_id: "corr-log-1",
      },
      () => transform({ level: "info", message: "hello" }, {}),
    );

    expect(formatted).toMatchObject({
      requestId: "req-log-1",
      trace_id: "trace-1",
      correlation_id: "corr-log-1",
    });
  });

  it("returns undefined outside any request context", () => {
    expect(getCurrentRequestId()).toBeUndefined();
    expect(getCurrentCorrelationId()).toBeUndefined();
  });
});
