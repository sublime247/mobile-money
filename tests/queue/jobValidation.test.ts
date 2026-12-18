const mockDlqAdd = jest.fn();
const mockLoggerError = jest.fn();

jest.mock("../../src/queue/dlq", () => ({
  deadLetterQueue: {
    add: (...args: unknown[]) => mockDlqAdd(...args),
  },
}));

jest.mock("../../src/utils/logger", () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
    error: (...args: unknown[]) => mockLoggerError(...args),
  },
}));

import { Job, UnrecoverableError } from "bullmq";
import {
  QUEUE_JOB_SCHEMAS,
  QueueJobValidationError,
  validateQueueJobPayload,
} from "../../src/schemas/queueJobs";
import {
  consumeValidatedJob,
  createValidatedProcessor,
  validateEnqueuePayload,
  validatedEnqueue,
} from "../../src/queue/jobValidation";

function makeFakeJob(data: unknown, overrides: Partial<Job> = {}): Job<unknown> {
  return {
    id: "job-123",
    name: "process",
    queueName: "test-queue",
    data,
    attemptsMade: 0,
    ...overrides,
  } as unknown as Job<unknown>;
}

describe("BullMQ job payload schema validation (#2657)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe("Zod schemas for payout, webhook, reconciliation, and notification", () => {
    it("defines schemas for all four job types", () => {
      expect(Object.keys(QUEUE_JOB_SCHEMAS).sort()).toEqual([
        "notification",
        "payout",
        "reconciliation",
        "webhook",
      ]);
    });

    it("accepts a valid payout job payload", () => {
      const payload = {
        transactionId: "tx-001",
        type: "withdraw" as const,
        amount: "150.50",
        phoneNumber: "+256700000001",
        provider: "mtn",
        stellarAddress: "GABC1234567890",
        priority: 2,
        category: "withdrawal" as const,
      };

      expect(validateQueueJobPayload("payout", payload)).toEqual(payload);
    });

    it("accepts a valid webhook job payload", () => {
      const payload = {
        webhookId: "wh-001",
        userId: "usr-001",
        url: "https://merchant.example.com/webhooks/momo",
        secret: "whsec_live_123",
        eventType: "transaction.completed",
        payload: { id: "tx-001", status: "completed" },
        useFlatPayload: false,
      };

      expect(validateQueueJobPayload("webhook", payload)).toEqual(payload);
    });

    it("accepts a valid reconciliation job payload", () => {
      const payload = {
        triggeredBy: "scheduler" as const,
        provider: "airtel",
        dryRun: false,
      };

      expect(validateQueueJobPayload("reconciliation", payload)).toEqual(payload);
    });

    it("accepts a valid notification job payload", () => {
      const payload = {
        channel: "sms" as const,
        recipient: "+254712345678",
        template: "payout_completed",
        data: { amount: "50.00", currency: "KES" },
        priority: "high" as const,
        transactionId: "tx-001",
      };

      expect(validateQueueJobPayload("notification", payload)).toEqual(payload);
    });
  });

  describe("Producer enqueue boundary (synchronous validation)", () => {
    it("rejects malformed payout payload synchronously with descriptive error", () => {
      const mockQueue = { add: jest.fn() };

      let caught: unknown;
      try {
        validatedEnqueue(mockQueue, "payout", "payout", {
          transactionId: "",
          amount: "-10",
          phoneNumber: "12",
          provider: "",
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(QueueJobValidationError);
      const err = caught as QueueJobValidationError;
      expect(err.jobType).toBe("payout");
      expect(err.message).toContain('Invalid "payout" job payload');
      expect(err.issues.length).toBeGreaterThanOrEqual(3);
      expect(mockQueue.add).not.toHaveBeenCalled();
    });

    it("rejects webhook payload with non-http(s) URL synchronously", () => {
      expect(() =>
        validateEnqueuePayload("webhook", {
          webhookId: "wh-1",
          userId: "u-1",
          url: "ftp://evil.example.com/hook",
          secret: "sec",
          eventType: "tx.failed",
          payload: {},
        }),
      ).toThrow(QueueJobValidationError);
    });

    it("rejects reconciliation payload with unknown fields (strict mode)", () => {
      expect(() =>
        validateEnqueuePayload("reconciliation", {
          triggeredBy: "scheduler",
          unexpectedLegacyField: true,
        }),
      ).toThrow(QueueJobValidationError);
    });

    it("rejects notification payload with unsupported channel synchronously", () => {
      expect(() =>
        validateEnqueuePayload("notification", {
          channel: "carrier_pigeon",
          recipient: "user@example.com",
          template: "welcome",
        }),
      ).toThrow(QueueJobValidationError);
    });

    it("calls queue.add with validated payload when valid", async () => {
      const fakeJob = makeFakeJob({});
      const mockQueue = { add: jest.fn().mockResolvedValue(fakeJob) };

      const payload = {
        channel: "email" as const,
        recipient: "alice@example.com",
        template: "receipt",
      };

      const result = await validatedEnqueue(
        mockQueue,
        "send-email",
        "notification",
        payload,
        { attempts: 3 },
      );

      expect(result).toBe(fakeJob);
      expect(mockQueue.add).toHaveBeenCalledWith(
        "send-email",
        payload,
        { attempts: 3 },
      );
    });
  });

  describe("Worker consume boundary (DLQ routing without infinite retries)", () => {
    it("passes validated payload to handler for valid jobs", async () => {
      const validPayload = {
        triggeredBy: "manual" as const,
        provider: "mtn",
      };
      const job = makeFakeJob(validPayload);
      const handler = jest.fn().mockResolvedValue("ok");

      const result = await consumeValidatedJob("reconciliation", job, handler);

      expect(result).toBe("ok");
      expect(handler).toHaveBeenCalledWith(validPayload, job);
      expect(mockDlqAdd).not.toHaveBeenCalled();
    });

    it("moves unparseable legacy payload directly to DLQ and throws UnrecoverableError", async () => {
      const legacyPayload = {
        legacy_tx_id: 999,
        broken: true,
      };
      const job = makeFakeJob(legacyPayload, {
        id: "legacy-job-42",
        name: "deliver",
        queueName: "webhook-callback-retries",
        attemptsMade: 0,
      });
      const handler = jest.fn();

      await expect(
        consumeValidatedJob("webhook", job, handler),
      ).rejects.toThrow(UnrecoverableError);

      expect(handler).not.toHaveBeenCalled();
      expect(mockDlqAdd).toHaveBeenCalledTimes(1);
      expect(mockDlqAdd).toHaveBeenCalledWith(
        "unparseable-job-payload",
        expect.objectContaining({
          originalJobId: "legacy-job-42",
          queueName: "webhook-callback-retries",
          jobName: "deliver",
          jobType: "webhook",
          data: legacyPayload,
          unparseable: true,
          validationIssues: expect.arrayContaining([
            expect.objectContaining({ path: expect.any(String) }),
          ]),
        }),
        expect.objectContaining({
          removeOnComplete: false,
          attempts: 1,
        }),
      );
      expect(mockLoggerError).toHaveBeenCalled();
    });

    it("createValidatedProcessor wraps handler cleanly for both valid and malformed jobs", async () => {
      const handler = jest.fn().mockResolvedValue({ sent: true });
      const processor = createValidatedProcessor("notification", handler);

      const validJob = makeFakeJob({
        channel: "push",
        recipient: "user-9",
        template: "tx_done",
      });
      await expect(processor(validJob)).resolves.toEqual({ sent: true });
      expect(handler).toHaveBeenCalledTimes(1);

      const badJob = makeFakeJob({ channel: "push" });
      await expect(processor(badJob)).rejects.toThrow(UnrecoverableError);
      expect(handler).toHaveBeenCalledTimes(1);
      expect(mockDlqAdd).toHaveBeenCalledTimes(1);
    });
  });
});
