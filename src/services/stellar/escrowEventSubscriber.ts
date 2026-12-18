// src/services/stellar/escrowEventSubscriber.ts
import { recordEscrowEvent } from "../../database/escrowEventRepository";
import { LedgerEventSync } from "./ledgerEventSync";

interface EscrowEventPayload {
  escrowId: string;
  amount: string;
  asset: string;
  // Add more fields as needed
}

type EscrowEventType = "lock" | "release";

export function startEventSubscription(): LedgerEventSync | null {
  const escrowContractId = process.env.ESCROW_CONTRACT_ID;
  if (!escrowContractId) {
    console.warn(
      "ESCROW_CONTRACT_ID not set – escrow event subscription disabled",
    );
    return null;
  }

  const streamKey = `escrow:${escrowContractId}`;
  const sync = new LedgerEventSync({
    contractId: escrowContractId,
    streamKey,
  });

  sync.start(async (_tx, operation) => {
    const eventType: EscrowEventType = operation.value?.type;
    if (eventType !== "lock" && eventType !== "release") return;
    const payload: EscrowEventPayload = operation.value?.payload || {};
    // A Soroban transaction carries a single operation, so checkpointing its
    // paging_token with the event cannot skip a sibling event.
    await recordEscrowEvent(
      {
        tx_hash: _tx.hash,
        // The low 12 bits of a Horizon operation id are its index in the tx.
        event_index: Number(BigInt(operation.id ?? 0) & BigInt(0xfff)),
        ledger: _tx.ledger_attr ?? _tx.ledger_seq,
        event_type: eventType,
        payload,
        created_at: new Date(),
      },
      { streamKey, pagingToken: _tx.paging_token },
    );
  });

  return sync;
}
