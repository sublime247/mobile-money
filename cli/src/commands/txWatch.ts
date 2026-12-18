import { Command } from "commander";
import chalk from "chalk";
import { getTransaction, Transaction } from "../api";
import { printError } from "../dashboard";

/** Statuses that end the watch loop. */
const TERMINAL_STATUSES = new Set(["completed", "failed", "refunded"]);
/** Terminal statuses that should make the process exit non-zero. */
const FAILURE_STATUSES = new Set(["failed", "refunded"]);

export const DEFAULT_POLL_INTERVAL_MS = 2000;
export const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

export interface TxWatchOptions {
  json?: boolean;
  timeout?: string;
  pollIntervalMs?: number;
}

export interface TxWatchResult {
  transaction: Transaction;
  /** Reason the watch loop ended. */
  outcome: "terminal" | "timeout";
  elapsedMs: number;
}

export type TransactionFetcher = (id: string) => Promise<Transaction>;
export type Sleeper = (ms: number) => Promise<void>;
export type ElapsedClock = () => number;

const defaultSleeper: Sleeper = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function formatElapsed(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

function statusColor(status: string): (text: string) => string {
  if (status === "completed") return chalk.green;
  if (status === "failed" || status === "refunded") return chalk.red;
  if (status === "pending" || status === "processing") return chalk.yellow;
  return chalk.gray;
}

function printLiveLine(tx: Transaction, elapsedMs: number): void {
  const color = statusColor(tx.status);
  process.stdout.write(
    `\r${chalk.bold("Status:")} ${color(tx.status.padEnd(10))} ${chalk.bold("Ref:")} ${tx.referenceNumber}  ${chalk.bold("Elapsed:")} ${formatElapsed(elapsedMs)}   `,
  );
}

/**
 * Polls a transaction's status until it reaches a terminal state
 * (completed/failed/refunded) or the timeout elapses, whichever comes
 * first. Pure polling logic, independent of Commander and process I/O, so
 * it can be exercised directly in tests with injected fetch/sleep/clock
 * functions instead of real time and a real API call.
 */
export async function watchTransaction(
  transactionId: string,
  options: {
    fetchTransaction?: TransactionFetcher;
    timeoutMs?: number;
    pollIntervalMs?: number;
    sleep?: Sleeper;
    now?: ElapsedClock;
    onUpdate?: (tx: Transaction, elapsedMs: number) => void;
  } = {},
): Promise<TxWatchResult> {
  const fetchTransaction = options.fetchTransaction ?? getTransaction;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const sleep = options.sleep ?? defaultSleeper;
  const now = options.now ?? Date.now;

  const startedAt = now();

  while (true) {
    const tx = await fetchTransaction(transactionId);
    const elapsedMs = now() - startedAt;
    options.onUpdate?.(tx, elapsedMs);

    if (TERMINAL_STATUSES.has(tx.status)) {
      return { transaction: tx, outcome: "terminal", elapsedMs };
    }

    if (elapsedMs >= timeoutMs) {
      return { transaction: tx, outcome: "timeout", elapsedMs };
    }

    await sleep(pollIntervalMs);
  }
}

/** Exit code `tx watch` should use for a given watch outcome. */
export function exitCodeForResult(result: TxWatchResult): number {
  if (result.outcome === "timeout") return 2;
  if (FAILURE_STATUSES.has(result.transaction.status)) return 1;
  return 0;
}

export async function executeTxWatch(
  transactionId: string,
  options: TxWatchOptions,
): Promise<TxWatchResult> {
  const timeoutMs = options.timeout
    ? Math.max(0, parseInt(options.timeout, 10)) * 1000
    : DEFAULT_TIMEOUT_MS;

  const result = await watchTransaction(transactionId, {
    timeoutMs,
    pollIntervalMs: options.pollIntervalMs,
    onUpdate: options.json
      ? undefined
      : (tx, elapsedMs) => printLiveLine(tx, elapsedMs),
  });

  if (!options.json) {
    // Clear the in-place status line before printing the final summary.
    process.stdout.write("\n");
  }

  return result;
}

export function registerTxWatchCommand(program: Command): void {
  program
    .command("tx watch <transactionId>")
    .description(
      "Watch a transaction's status until it completes, fails, is refunded, or the timeout elapses",
    )
    .option("--json", "Output machine-readable JSON (no live status line)")
    .option(
      "--timeout <seconds>",
      `Give up after this many seconds (default ${DEFAULT_TIMEOUT_MS / 1000})`,
    )
    .action(async (transactionId: string, options: TxWatchOptions) => {
      try {
        const result = await executeTxWatch(transactionId, options);

        if (options.json) {
          console.log(
            JSON.stringify(
              {
                transaction: result.transaction,
                outcome: result.outcome,
                elapsedMs: result.elapsedMs,
              },
              null,
              2,
            ),
          );
        } else if (result.outcome === "timeout") {
          console.log(
            chalk.yellow(
              `\nTimed out after ${formatElapsed(result.elapsedMs)} waiting for transaction ${transactionId}. Last known status: ${result.transaction.status}.`,
            ),
          );
        } else {
          const color = statusColor(result.transaction.status);
          console.log(
            `${chalk.bold("Transaction:")} ${chalk.cyan(result.transaction.id)}`,
          );
          console.log(
            `${chalk.bold("Reference:  ")} ${result.transaction.referenceNumber}`,
          );
          console.log(
            `${chalk.bold("Status:     ")} ${color(result.transaction.status)}`,
          );
          console.log(
            `${chalk.bold("Elapsed:    ")} ${formatElapsed(result.elapsedMs)}`,
          );
        }

        process.exitCode = exitCodeForResult(result);
      } catch (err) {
        printError(
          `Failed to watch transaction ${transactionId}`,
          err instanceof Error ? err : undefined,
          "ERR_TX_WATCH",
        );
        process.exitCode = 1;
      }
    });
}
