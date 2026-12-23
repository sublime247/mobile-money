import { Request, Response, NextFunction } from "express";
import { requestId } from "../../middleware/requestId";
import { requestContext } from "../../utils/logger";

describe("requestId middleware", () => {
  let mockReq: Request & { id?: string };
  let mockRes: Partial<Response>;
  let mockNext: NextFunction;

  beforeEach(() => {
    mockReq = {
      headers: {},
    } as Request & { id?: string };
    mockRes = {
      setHeader: jest.fn(),
    };
    mockNext = jest.fn();
  });

  it("should generate a new UUID when no X-Request-ID header is provided", () => {
    requestId(mockReq, mockRes as Response, mockNext);

    expect(mockReq.id).toBeDefined();
    expect(mockReq.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(mockNext).toHaveBeenCalled();
  });

  it("should use existing X-Request-ID header when provided", () => {
    const customRequestId = "custom-request-id-123";
    mockReq.headers = { "x-request-id": customRequestId } as Record<
      string,
      string
    >;

    requestId(mockReq, mockRes as Response, mockNext);

    expect(mockReq.id).toBe(customRequestId);
    expect(mockNext).toHaveBeenCalled();
  });

  it("should set X-Request-ID header on response", () => {
    requestId(mockReq, mockRes as Response, mockNext);

    expect(mockRes.setHeader).toHaveBeenCalledWith("X-Request-ID", mockReq.id);
  });

  it("should accept client-provided ID from header", () => {
    const clientId = "client-provided-id";
    mockReq.headers = { "x-request-id": clientId } as Record<string, string>;

    requestId(mockReq, mockRes as Response, mockNext);

    expect(mockReq.id).toBe(clientId);
    expect(mockRes.setHeader).toHaveBeenCalledWith("X-Request-ID", clientId);
  });

  it("generates a new UUID when the incoming header contains unsafe characters", () => {
    mockReq.headers = { "x-request-id": "bad; rm -rf /" } as Record<string, string>;

    requestId(mockReq, mockRes as Response, mockNext);

    expect(mockReq.id).toBeDefined();
    expect(mockReq.id).not.toBe("bad; rm -rf /");
    expect(mockReq.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
  });

  it("generates a new UUID when the incoming header is an empty string", () => {
    mockReq.headers = { "x-request-id": "" } as Record<string, string>;

    requestId(mockReq, mockRes as Response, mockNext);

    expect(mockReq.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
  });

  it("generates a new UUID when the incoming header exceeds the length cap", () => {
    mockReq.headers = { "x-request-id": "a".repeat(200) } as Record<string, string>;

    requestId(mockReq, mockRes as Response, mockNext);

    expect(mockReq.id).toBeDefined();
    expect(mockReq.id!.length).toBeLessThan(200);
  });

  it("accepts the array form Express can produce for a repeated header", () => {
    mockReq.headers = { "x-request-id": ["first-id", "second-id"] } as unknown as Record<
      string,
      string
    >;

    requestId(mockReq, mockRes as Response, mockNext);

    expect(mockReq.id).toBe("first-id");
  });

  it("makes request_id available via requestContext (AsyncLocalStorage) for the rest of the request", () => {
    let observed: string | undefined;
    const next: NextFunction = () => {
      observed = requestContext.getStore()?.request_id;
    };

    requestId(mockReq, mockRes as Response, next);

    expect(observed).toBe(mockReq.id);
  });

  it("preserves an existing requestContext store's fields instead of discarding them", () => {
    let observedCorrelationId: string | undefined;
    const next: NextFunction = () => {
      observedCorrelationId = requestContext.getStore()?.correlation_id;
    };

    requestContext.run({ trace_id: "t-1", correlation_id: "pre-existing-correlation" }, () => {
      requestId(mockReq, mockRes as Response, next);
    });

    expect(observedCorrelationId).toBe("pre-existing-correlation");
  });
});
