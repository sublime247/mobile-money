/**
 * In-memory store of processed webhook event IDs, so a retried delivery of
 * the same event (bridges retry on anything but a prompt 2xx) does not run
 * side effects twice.
 *
 * In-memory only: this resets on process restart and does not share state
 * across multiple instances. That's an acceptable starting point for the
 * starter template; a production deployment running more than one instance
 * should swap this for a shared Redis store (see the webhook-signature
 * section in bridge-starter-node/README or the main service's use of Redis
 * for the same pattern).
 */

export interface ProcessedEventStore {
  /** Returns true if this is the first time `id` has been seen. */
  markIfNew(id: string): boolean;
  has(id: string): boolean;
  size(): number;
}

export function createInMemoryProcessedEventStore(
  maxSize = 10_000,
): ProcessedEventStore {
  const seen = new Set<string>();

  return {
    markIfNew(id: string): boolean {
      if (seen.has(id)) return false;
      if (seen.size >= maxSize) {
        // Evict the oldest entry (Sets preserve insertion order) rather than
        // growing unboundedly.
        const oldest = seen.values().next().value;
        if (oldest !== undefined) seen.delete(oldest);
      }
      seen.add(id);
      return true;
    },
    has(id: string): boolean {
      return seen.has(id);
    },
    size(): number {
      return seen.size;
    },
  };
}

export const processedEvents = createInMemoryProcessedEventStore();
