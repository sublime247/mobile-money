#!/usr/bin/env tsx
/**
 * Validate the certificate renewal plan and alert operators.
 *
 * Checks each domain, lists the ones due for renewal and, outside a dry run,
 * sends PagerDuty/Slack alerts for certificates within 14 days of expiry (see
 * cert_check.ts for the channels). It does not issue certificates.
 *
 * Usage:
 *   npx tsx scripts/ssl-renew.ts [--dry-run | --force] [--threshold N] [--domains a.com,b.io]
 */

import fs from "fs";
import path from "path";
import {
  checkDomains,
  loadConfiguredDomains,
  logAlertOutcomes,
  sendAlerts,
  summarizeResults,
} from "./cert_check";

interface RenewalConfig {
  acme?: { email?: string };
  provider?: string;
  renewal?: { threshold_days?: number; dry_run_by_default?: boolean };
  domains?: string[];
}

interface Options {
  threshold: number;
  domains: string[];
  dryRun: boolean;
  force: boolean;
}

function readConfig(): RenewalConfig {
  const configPath = path.resolve(process.cwd(), "config", "ssl-renewal.json");
  if (!fs.existsSync(configPath)) return {};
  return JSON.parse(fs.readFileSync(configPath, "utf8")) as RenewalConfig;
}

function parseOptions(config: RenewalConfig): Options {
  const args = process.argv.slice(2);
  const valueAfter = (name: string): string | undefined => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
  };

  const configuredThreshold = config.renewal?.threshold_days ?? 30;
  const threshold = Number(valueAfter("--threshold") ?? configuredThreshold);
  const domainsValue = valueAfter("--domains");
  let domains = (
    domainsValue
      ? domainsValue.split(",")
      : (process.env.CERT_CHECK_DOMAINS?.split(",") ?? config.domains ?? [])
  )
    .map((domain) => domain.trim())
    .filter(Boolean);
  // Fall back to the monitored domains, so both scripts cover the same list
  if (domains.length === 0) domains = loadConfiguredDomains();

  if (!Number.isInteger(threshold) || threshold < 1) {
    throw new Error("--threshold must be a positive integer");
  }

  return {
    threshold,
    domains,
    dryRun:
      args.includes("--dry-run") ||
      (!args.includes("--force") &&
        config.renewal?.dry_run_by_default === true),
    force: args.includes("--force"),
  };
}

async function main(): Promise<void> {
  const config = readConfig();
  const options = parseOptions(config);
  const email = process.env.ACME_EMAIL || config.acme?.email || "";

  if (options.domains.length === 0 && !options.force) {
    throw new Error(
      "No domains configured; provide --domains, or list them in config/ssl-renewal.json or config/cert_domains.json",
    );
  }

  console.log(`[ssl-renew] Provider: ${config.provider || "certbot"}`);
  console.log(`[ssl-renew] Threshold: ${options.threshold} days`);
  console.log(
    `[ssl-renew] Domains: ${options.domains.join(", ") || "all configured certificates"}`,
  );

  const summary = summarizeResults(
    await checkDomains(options.domains, 3),
    options.threshold,
  );
  for (const result of summary.results) {
    const due = summary.expiringDomains.includes(result.domain);
    console.log(
      result.error
        ? `[ssl-renew] ${result.domain}: could not be checked (${result.error})`
        : `[ssl-renew] ${result.domain}: ${result.daysRemaining} days remaining${due ? ", renewal due" : ""}`,
    );
  }

  if (options.dryRun) {
    if (summary.alertDomains.length > 0) {
      console.log(
        `[ssl-renew] Dry run: would alert operators about ${summary.alertDomains.join(", ")}`,
      );
    }
    console.log(
      "[ssl-renew] Dry run: renewal plan validated; no certificate changes made.",
    );
    if (!email)
      console.log(
        "[ssl-renew] ACME_EMAIL is not configured; live renewal requires it.",
      );
    return;
  }

  // Before the email check: a misconfigured renewal is when operators most need
  // to hear about an expiring certificate.
  logAlertOutcomes("[ssl-renew]", summary, await sendAlerts(summary));

  if (!email) {
    throw new Error(
      "ACME_EMAIL or config.acme.email is required for forced renewal",
    );
  }

  console.log(
    "[ssl-renew] Live renewal must be performed by the workflow's certbot step after prerequisite validation.",
  );
}

main().catch((error) => {
  console.error(
    `[ssl-renew] ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
});
