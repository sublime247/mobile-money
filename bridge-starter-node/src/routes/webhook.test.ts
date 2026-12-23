import crypto from "crypto";
import request from "supertest";

process.env.WEBHOOK_SECRET = "test-webhook-secret";

// eslint-disable-next-line @typescript-eslint/no-var-requires
import app from "../app";
import { processedEvents } from "../services/processedEvents";

function sign(payload: object): { body: string; signature: string } {
  const body = JSON.stringify(payload);
  const signature = crypto
    .createHmac("sha256", "test-webhook-secret")
    .update(body)
    .digest("hex");
  return { body, signature: `sha256=${signature}` };
}

describe("POST /api/webhook", () => {
  it("accepts a correctly-signed webhook and returns 200", async () => {
    const { body, signature } = sign({
      id: `evt-${Date.now()}-a`,
      type: "payment.success",
      data: { id: "pay_1", amount: 100, status: "succeeded" },
    });

    const res = await request(app)
      .post("/api/webhook")
      .set("Content-Type", "application/json")
      .set("x-bridge-signature", signature)
      .send(body);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true, duplicate: false });
  });

  it("rejects a request with an invalid signature with 401", async () => {
    const { body } = sign({
      id: `evt-${Date.now()}-b`,
      type: "payment.success",
      data: { id: "pay_2", amount: 200, status: "succeeded" },
    });

    const res = await request(app)
      .post("/api/webhook")
      .set("Content-Type", "application/json")
      .set("x-bridge-signature", "sha256=deadbeef")
      .send(body);

    expect(res.status).toBe(401);
  });

  it("rejects a request with no signature header with 401", async () => {
    const { body } = sign({
      id: `evt-${Date.now()}-c`,
      type: "payment.success",
      data: { id: "pay_3", amount: 300, status: "succeeded" },
    });

    const res = await request(app)
      .post("/api/webhook")
      .set("Content-Type", "application/json")
      .send(body);

    expect(res.status).toBe(401);
  });

  it("marks a repeated event id as a duplicate instead of reprocessing it", async () => {
    const eventId = `evt-${Date.now()}-dup`;
    const { body, signature } = sign({
      id: eventId,
      type: "payment.success",
      data: { id: "pay_4", amount: 400, status: "succeeded" },
    });

    const first = await request(app)
      .post("/api/webhook")
      .set("Content-Type", "application/json")
      .set("x-bridge-signature", signature)
      .send(body);
    expect(first.body).toEqual({ received: true, duplicate: false });

    const second = await request(app)
      .post("/api/webhook")
      .set("Content-Type", "application/json")
      .set("x-bridge-signature", signature)
      .send(body);
    expect(second.status).toBe(200);
    expect(second.body).toEqual({ received: true, duplicate: true });

    expect(processedEvents.has(eventId)).toBe(true);
  });

  it("rejects a payload with no event id with 400, without touching the dedup store", async () => {
    const { body, signature } = sign({
      type: "payment.success",
      data: { id: "pay_5", amount: 500, status: "succeeded" },
    });
    const sizeBefore = processedEvents.size();

    const res = await request(app)
      .post("/api/webhook")
      .set("Content-Type", "application/json")
      .set("x-bridge-signature", signature)
      .send(body);

    expect(res.status).toBe(400);
    expect(processedEvents.size()).toBe(sizeBefore);
  });
});
