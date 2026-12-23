#!/usr/bin/env node
import { Command } from "commander";
import { registerAuthCommand } from "./commands/auth";
import { registerConfigCommand } from "./commands/config";
import { registerProfileCommand } from "./commands/profile";
import { registerRetryCommand } from "./commands/retry";
import { registerStatusCommand } from "./commands/status";
import { registerDashboardCommand } from "./commands/dashboard";
import { registerEscrowCommand } from "./commands/escrow";
import { registerReconcileCommand } from "./commands/reconcile";
import { registerReconcileDiffCommand } from "./commands/reconcileDiff";
import { registerReconciliationRunCommand } from "./commands/reconciliationRun";
import { registerBridgeCommands } from "./commands/bridge";
import { registerWalletRotateCommand } from "./commands/walletRotate";
import { registerTestConnectivityCommand } from "./commands/testConnectivity";
import { registerTxWatchCommand } from "./commands/txWatch";
import { printError } from "./dashboard";

const program = new Command("momo-cli")
  .version("1.0.0")
  .description("Admin maintenance CLI for mobile-money");

registerAuthCommand(program);
registerStatusCommand(program);
registerRetryCommand(program);
registerConfigCommand(program);
registerProfileCommand(program);
registerDashboardCommand(program);
registerEscrowCommand(program);
registerReconcileCommand(program);
registerReconcileDiffCommand(program);
registerReconciliationRunCommand(program);
registerBridgeCommands(program);
registerWalletRotateCommand(program);
registerTestConnectivityCommand(program);
registerTxWatchCommand(program);

program.parseAsync(process.argv).catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  printError(msg, err instanceof Error ? err : undefined, "ERR_CLI");
  process.exit(1);
});
