import { runFeeBumpWatchdogOnce } from "../stellar/feeBumpWatchdog";

/**
 * Congestion Fee-Bump Watchdog Job (#2334)
 * Submits real fee bumps through the pending-transaction watchdog, which the
 * scheduler already runs as "pending-fee-bump-watchdog". Do not schedule both.
 */
export async function runCongestionFeeBumpWatchdog(): Promise<number> {
  const { bumped } = await runFeeBumpWatchdogOnce();
  return bumped;
}
