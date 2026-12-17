// src/database/escrowEventRepository.ts
import { pool } from "../config/database";
import { advanceEventSyncCheckpoint } from "./eventSyncStateRepository";

export interface EscrowEvent {
  tx_hash: string;
  event_index: number;
  ledger: number;
  event_type: "lock" | "release";
  payload: Record<string, any>;
  created_at: Date;
}

/**
 * Stores an event and advances the stream checkpoint in one transaction, so the
 * cursor never moves past an event that was not written. Returns false when the
 * (tx_hash, event_index) pair was already stored.
 */
export async function recordEscrowEvent(
  event: EscrowEvent,
  checkpoint: { streamKey: string; pagingToken: string },
): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query(
      `
        INSERT INTO escrow_events (tx_hash, event_index, ledger, event_type, payload, created_at)
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (tx_hash, event_index) DO NOTHING;
      `,
      [
        event.tx_hash,
        event.event_index,
        event.ledger,
        event.event_type,
        JSON.stringify(event.payload),
        event.created_at,
      ],
    );
    await advanceEventSyncCheckpoint(
      checkpoint.streamKey,
      checkpoint.pagingToken,
      event.ledger,
      client,
    );
    await client.query("COMMIT");
    return (result.rowCount ?? 0) > 0;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
