import type { Request, Response } from "express";
import {
  exceedsDepth,
  jsonDepthGuard,
} from "../../src/middleware/jsonDepthGuard";

function nested(levels: number): unknown {
  let value: unknown = 1;
  for (let i = 0; i < levels; i++) value = { child: value };
  return value;
}

function run(body: unknown) {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  jsonDepthGuard(10)({ body } as Request, res as unknown as Response, next);
  return { res, next };
}

describe("jsonDepthGuard", () => {
  it("accepts a body at the limit", () => {
    expect(run(nested(10)).next).toHaveBeenCalled();
  });

  it("rejects a body one level too deep with a 400", () => {
    const { res, next } = run(nested(11));
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ code: "PAYLOAD_TOO_DEEP" }),
    );
  });

  it("counts array levels and survives very deep input", () => {
    expect(exceedsDepth([[[1]]], 2)).toBe(true);
    expect(exceedsDepth(nested(100_000), 10)).toBe(true);
  });

  it("ignores empty and non-object bodies", () => {
    for (const body of [undefined, null, "text", Buffer.from("raw")]) {
      expect(run(body).next).toHaveBeenCalled();
    }
  });
});
