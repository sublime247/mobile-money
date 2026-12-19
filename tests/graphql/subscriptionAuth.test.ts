import {
  createSubscriptionResolvers,
  canSeeAnyDispute,
  ownsDispute,
} from "../../src/graphql/subscriptionResolvers";
import { SubscriptionChannels } from "../../src/graphql/subscriptions";

/**
 * Minimal single-channel-per-iterator pubsub fake implementing the
 * `asyncIterator(channel)` shape the resolvers actually call (see
 * `TypedPubSub` in src/graphql/subscriptions.ts), since the published
 * `graphql-subscriptions` PubSub class exposes a different, un-typed
 * async-iterator API in the version pinned here.
 */
class FakePubSub {
  private listeners = new Map<string, Array<(payload: unknown) => void>>();

  async publish(channel: string, payload: unknown): Promise<void> {
    for (const listener of this.listeners.get(channel) ?? []) {
      listener(payload);
    }
  }

  asyncIterator<T>(channel: string): AsyncIterableIterator<T> {
    const queue: T[] = [];
    const waiters: Array<(value: IteratorResult<T>) => void> = [];
    const onEvent = (payload: unknown) => {
      const waiter = waiters.shift();
      if (waiter) {
        waiter({ value: payload as T, done: false });
      } else {
        queue.push(payload as T);
      }
    };
    const list = this.listeners.get(channel) ?? [];
    list.push(onEvent);
    this.listeners.set(channel, list);

    return {
      next(): Promise<IteratorResult<T>> {
        if (queue.length > 0) {
          return Promise.resolve({ value: queue.shift() as T, done: false });
        }
        return new Promise((resolve) => waiters.push(resolve));
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
  }
}

// ---------------------------------------------------------------------------
// canSeeAnyDispute / ownsDispute (issue #2674)
// ---------------------------------------------------------------------------

describe("canSeeAnyDispute", () => {
  it("returns true for a shared-API-key context with no role claim", () => {
    expect(canSeeAnyDispute({ auth: { authenticated: true, subject: "api-client" } })).toBe(
      true,
    );
  });

  it("returns true for an admin role", () => {
    expect(canSeeAnyDispute({ auth: { role: "admin" } })).toBe(true);
  });

  it("returns true for a super-admin role", () => {
    expect(canSeeAnyDispute({ auth: { role: "super-admin" } })).toBe(true);
  });

  it("returns false for a regular user role", () => {
    expect(canSeeAnyDispute({ auth: { role: "user" } })).toBe(false);
  });
});

describe("ownsDispute", () => {
  it("allows an admin to see any dispute regardless of ownership", () => {
    expect(
      ownsDispute(
        { auth: { role: "admin", subject: "someone-else" } },
        { reportedBy: "customer-1", assignedTo: "agent-9" },
      ),
    ).toBe(true);
  });

  it("allows the reporter to see their own dispute", () => {
    expect(
      ownsDispute(
        { auth: { role: "user", subject: "customer-1" } },
        { reportedBy: "customer-1", assignedTo: null },
      ),
    ).toBe(true);
  });

  it("allows the assigned agent to see a dispute assigned to them", () => {
    expect(
      ownsDispute(
        { auth: { role: "agent", subject: "agent-9" } },
        { reportedBy: "customer-1", assignedTo: "agent-9" },
      ),
    ).toBe(true);
  });

  it("blocks an unrelated user from seeing someone else's dispute", () => {
    expect(
      ownsDispute(
        { auth: { role: "user", subject: "customer-2" } },
        { reportedBy: "customer-1", assignedTo: "agent-9" },
      ),
    ).toBe(false);
  });

  it("blocks when there is no subject at all", () => {
    expect(
      ownsDispute(
        { auth: { role: "user", subject: null } },
        { reportedBy: "customer-1", assignedTo: null },
      ),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Subscription resolvers — end-to-end filtering via withFilter (issue #2674)
// ---------------------------------------------------------------------------

describe("createSubscriptionResolvers — dispute tenant/user isolation", () => {
  function authCtx(subject: string | null, role?: string) {
    return { auth: { authenticated: true, subject, role } };
  }

  it("rejects an unauthenticated subscribe attempt immediately", async () => {
    const pubsub = new FakePubSub();
    const resolvers = createSubscriptionResolvers(pubsub as any);

    // withFilter wraps the async-iterator factory, so the auth check's
    // throw surfaces as a rejected promise rather than a synchronous throw.
    await expect(
      resolvers.Subscription.disputeCreated.subscribe(
        null,
        {},
        { auth: { authenticated: false } },
      ),
    ).rejects.toThrow(/UNAUTHENTICATED/);
  });

  it("delivers a disputeCreated event only to its reporter, not to an unrelated user", async () => {
    const pubsub = new FakePubSub();
    const resolvers = createSubscriptionResolvers(pubsub as any);

    const ownerIterator = await resolvers.Subscription.disputeCreated.subscribe(
      null,
      {},
      authCtx("customer-1", "user"),
    );
    const strangerIterator = await resolvers.Subscription.disputeCreated.subscribe(
      null,
      {},
      authCtx("customer-2", "user"),
    );

    const payload = {
      id: "dispute-1",
      transactionId: "tx-1",
      reason: "unauthorized charge",
      status: "open",
      reportedBy: "customer-1",
      createdAt: new Date().toISOString(),
    };

    const ownerNext = (ownerIterator as AsyncIterator<unknown>).next();
    const strangerNext = withTimeout(
      (strangerIterator as AsyncIterator<unknown>).next(),
      150,
    );

    await pubsub.publish(SubscriptionChannels.DISPUTE_CREATED, payload);

    const ownerResult = await ownerNext;
    expect((ownerResult as any).value.id).toBe("dispute-1");

    const strangerResult = await strangerNext;
    expect(strangerResult).toBe(TIMED_OUT);
  });

  it("lets an admin receive disputeCreated events for anyone", async () => {
    const pubsub = new FakePubSub();
    const resolvers = createSubscriptionResolvers(pubsub as any);

    const adminIterator = await resolvers.Subscription.disputeCreated.subscribe(
      null,
      {},
      authCtx("admin-1", "admin"),
    );

    const payload = {
      id: "dispute-2",
      transactionId: "tx-2",
      reason: "duplicate payment",
      status: "open",
      reportedBy: "customer-3",
      createdAt: new Date().toISOString(),
    };

    const adminNext = (adminIterator as AsyncIterator<unknown>).next();
    await pubsub.publish(SubscriptionChannels.DISPUTE_CREATED, payload);

    const result = await adminNext;
    expect((result as any).value.id).toBe("dispute-2");
  });

  it("delivers a disputeUpdated event to the assigned agent but not to an unrelated agent", async () => {
    const pubsub = new FakePubSub();
    const resolvers = createSubscriptionResolvers(pubsub as any);

    const assignedIterator = await resolvers.Subscription.disputeUpdated.subscribe(
      null,
      {},
      authCtx("agent-9", "agent"),
    );
    const otherAgentIterator = await resolvers.Subscription.disputeUpdated.subscribe(
      null,
      {},
      authCtx("agent-10", "agent"),
    );

    const payload = {
      id: "dispute-3",
      status: "investigating",
      assignedTo: "agent-9",
      resolution: null,
      updatedAt: new Date().toISOString(),
    };

    const assignedNext = (assignedIterator as AsyncIterator<unknown>).next();
    const otherNext = withTimeout(
      (otherAgentIterator as AsyncIterator<unknown>).next(),
      150,
    );

    await pubsub.publish(SubscriptionChannels.DISPUTE_UPDATED, payload);

    const assignedResult = await assignedNext;
    expect((assignedResult as any).value.id).toBe("dispute-3");

    const otherResult = await otherNext;
    expect(otherResult).toBe(TIMED_OUT);
  });
});

// ---------------------------------------------------------------------------
// Test helper: race a promise against a timeout without leaving a dangling
// iterator read hanging forever when a filtered-out event never resolves it.
// ---------------------------------------------------------------------------

const TIMED_OUT = Symbol("timed-out");

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  return Promise.race([
    promise,
    new Promise<typeof TIMED_OUT>((resolve) => setTimeout(() => resolve(TIMED_OUT), ms)),
  ]);
}
