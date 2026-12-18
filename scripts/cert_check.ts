#!/usr/bin/env tsx
/**
 * HTTPS Certificate Expiry Check
 *
 * Connects to each configured domain over TLS and reports how many days remain
 * before the certificate expires. Suitable for use in CI/CD pipelines and
 * cron-scheduled GitHub Actions.
 *
 * Usage:
 *   npx tsx scripts/cert_check.ts                     # uses config/cert_domains.json
 *   npx tsx scripts/cert_check.ts --threshold 45      # renewal window in days
 *   npx tsx scripts/cert_check.ts --alert-threshold 7 # page operators at 7 days
 *   npx tsx scripts/cert_check.ts --domains a.com,b.io
 *   npx tsx scripts/cert_check.ts --json              # machine-readable output only
 *   npx tsx scripts/cert_check.ts --no-alert          # never send alerts
 *
 * Environment variable overrides:
 *   CERT_CHECK_DOMAINS    comma-separated domain list (overrides config file)
 *   CERT_CHECK_THRESHOLD  days threshold (default 30)
 *   CERT_ALERT_THRESHOLD  days at which operators are alerted (default 14)
 *   CERT_CHECK_ATTEMPTS   connection attempts per domain before giving up (default 3)
 *
 * Alert channels (each is used when its variable is set):
 *   PAGERDUTY_INTEGRATION_KEY  one PagerDuty incident per domain
 *   SLACK_WEBHOOK_URL          one Slack message listing every domain
 *
 * Exit codes:
 *   0  every certificate is valid for longer than the threshold
 *   1  at least one certificate is expired or expires within the threshold
 *      (renewal is needed) - the offending domains are named in the output
 *   2  invalid usage or configuration (no domains, bad threshold, bad config)
 *   3  no certificate is expiring, but at least one domain could not be checked
 *      (unreachable / no certificate returned) after all attempts
 */

import * as tls from "tls";
import * as fs from "fs";
import * as path from "path";

// ── Types ───────────────────────────────────────────────────────────────────

export interface CheckOptions {
  domains: string[];
  thresholdDays: number;
  alertThresholdDays: number;
  json: boolean;
  alert: boolean;
  attempts: number;
}

export interface CertResult {
  domain: string;
  valid: boolean;
  daysRemaining: number | null;
  expiresAt: string | null;
  issuer: string | null;
  error: string | null;
}

export interface CertSummary {
  thresholdDays: number;
  /** Operators are alerted at this many days; never above `thresholdDays`. */
  alertThresholdDays: number;
  checkedAt: string;
  /** Every domain that was checked, in the order given. */
  domains: string[];
  /** Domains whose certificate is expired or expires within the threshold. */
  expiringDomains: string[];
  /** The subset of `expiringDomains` within the alert threshold. */
  alertDomains: string[];
  /** Domains that could not be checked (connection error, no certificate). */
  unreachableDomains: string[];
  results: CertResult[];
}

export const DEFAULT_THRESHOLD_DAYS = 30;
export const DEFAULT_ALERT_THRESHOLD_DAYS = 14;

export const EXIT_OK = 0;
export const EXIT_EXPIRING = 1;
export const EXIT_CONFIG_ERROR = 2;
export const EXIT_UNVERIFIED = 3;

// ── CLI argument parsing ────────────────────────────────────────────────────

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseDomainList(value: string): string[] {
  return value
    .split(",")
    .map((d) => d.trim())
    .filter(Boolean);
}

const DOMAIN_PATTERN =
  /^(?=.{1,253}(:|$))([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9](:\d{1,5})?$/i;

/**
 * Validate the contents of config/cert_domains.json:
 * `{ "domains": ["host.example.com", "host.example.com:8443"] }`.
 * Throws a message naming the bad entry, so a typo is not skipped silently.
 */
export function parseDomainConfig(config: unknown): string[] {
  const domains = (config as { domains?: unknown } | null)?.domains;
  if (!Array.isArray(domains) || domains.length === 0) {
    throw new Error('"domains" must be a non-empty array');
  }
  for (const domain of domains) {
    if (typeof domain !== "string" || !DOMAIN_PATTERN.test(domain)) {
      throw new Error(
        `invalid domain ${JSON.stringify(domain)} (expected "host" or "host:port", without a scheme or path)`,
      );
    }
  }
  const duplicate = domains.find((d, i) => domains.indexOf(d) !== i);
  if (duplicate) throw new Error(`duplicate domain "${duplicate}"`);
  return domains;
}

/** Read config/cert_domains.json; returns an empty list if it does not exist. */
export function loadConfiguredDomains(): string[] {
  const configPath = path.resolve(
    __dirname,
    "..",
    "config",
    "cert_domains.json",
  );
  if (!fs.existsSync(configPath)) return [];
  return parseDomainConfig(JSON.parse(fs.readFileSync(configPath, "utf-8")));
}

function parseArgs(): CheckOptions {
  const args = process.argv.slice(2);
  let thresholdDays = Number(
    process.env.CERT_CHECK_THRESHOLD || DEFAULT_THRESHOLD_DAYS,
  );
  let alertThreshold = process.env.CERT_ALERT_THRESHOLD;
  let domains: string[] = [];
  let json = false;
  let alert = true;
  const attempts = parseInt(process.env.CERT_CHECK_ATTEMPTS || "3", 10);

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--threshold" && args[i + 1]) {
      thresholdDays = Number(args[i + 1]);
      i++;
    } else if (args[i] === "--alert-threshold" && args[i + 1]) {
      alertThreshold = args[i + 1];
      i++;
    } else if (args[i] === "--domains" && args[i + 1]) {
      domains = parseDomainList(args[i + 1]);
      i++;
    } else if (args[i] === "--json") {
      json = true;
    } else if (args[i] === "--no-alert") {
      alert = false;
    }
  }

  // Environment variable override
  if (domains.length === 0 && process.env.CERT_CHECK_DOMAINS) {
    domains = parseDomainList(process.env.CERT_CHECK_DOMAINS);
  }

  // Fall back to config file
  if (domains.length === 0) {
    try {
      domains = loadConfiguredDomains();
    } catch (err) {
      console.error(
        `[cert-check] Invalid config/cert_domains.json: ${errorMessage(err)}`,
      );
      process.exit(EXIT_CONFIG_ERROR);
    }
  }

  if (domains.length === 0) {
    console.error(
      "[cert-check] No domains configured. Provide via --domains, CERT_CHECK_DOMAINS env, or config/cert_domains.json.",
    );
    process.exit(EXIT_CONFIG_ERROR);
  }

  // With a renewal threshold below 14 days, alert at that threshold instead.
  const alertThresholdDays = alertThreshold
    ? Number(alertThreshold)
    : Math.min(DEFAULT_ALERT_THRESHOLD_DAYS, thresholdDays);

  for (const days of [thresholdDays, alertThresholdDays]) {
    if (!Number.isInteger(days) || days < 1) {
      console.error("[cert-check] Thresholds must be positive integers.");
      process.exit(EXIT_CONFIG_ERROR);
    }
  }
  if (alertThresholdDays > thresholdDays) {
    console.error(
      `[cert-check] The alert threshold (${alertThresholdDays}) must not exceed the threshold (${thresholdDays}).`,
    );
    process.exit(EXIT_CONFIG_ERROR);
  }

  return {
    domains,
    thresholdDays,
    alertThresholdDays,
    json,
    alert,
    attempts: Number.isFinite(attempts) && attempts >= 1 ? attempts : 3,
  };
}

// ── Certificate check ───────────────────────────────────────────────────────

function failedResult(domain: string, error: string): CertResult {
  return {
    domain,
    valid: false,
    daysRemaining: null,
    expiresAt: null,
    issuer: null,
    error,
  };
}

/** Turn the peer certificate of `domain` into a result, based on `valid_to`. */
export function inspectCertificate(
  domain: string,
  cert: Pick<tls.PeerCertificate, "valid_to" | "issuer"> | null | undefined,
  now: Date = new Date(),
): CertResult {
  if (!cert || !cert.valid_to) {
    return failedResult(domain, "No certificate returned");
  }

  const expiresAt = new Date(cert.valid_to);
  if (Number.isNaN(expiresAt.getTime())) {
    // NaN compares false with every threshold and would pass as healthy
    return failedResult(
      domain,
      `Unreadable certificate expiry: ${cert.valid_to}`,
    );
  }

  const daysRemaining = Math.floor(
    (expiresAt.getTime() - now.getTime()) / (1000 * 60 * 60 * 24),
  );

  return {
    domain,
    valid: expiresAt.getTime() > now.getTime(),
    daysRemaining,
    expiresAt: expiresAt.toISOString(),
    issuer: cert.issuer
      ? String(cert.issuer.O || cert.issuer.CN || JSON.stringify(cert.issuer))
      : "Unknown",
    error: null,
  };
}

function checkCertificate(
  domain: string,
  timeoutMs = 10_000,
): Promise<CertResult> {
  return new Promise((resolve) => {
    const [host, portStr] = domain.split(":");
    const port = parseInt(portStr || "443", 10);

    const socket = tls.connect(
      {
        host,
        port,
        servername: host,
        rejectUnauthorized: false, // we want to inspect even invalid certs
        timeout: timeoutMs,
      },
      () => {
        const cert = socket.getPeerCertificate();
        socket.destroy();
        resolve(inspectCertificate(domain, cert));
      },
    );

    socket.on("error", (err) => {
      socket.destroy();
      resolve(failedResult(domain, err.message));
    });

    socket.on("timeout", () => {
      socket.destroy();
      resolve(
        failedResult(domain, `Connection timed out after ${timeoutMs}ms`),
      );
    });
  });
}

/**
 * Retry transient connection failures (DNS blips, resets, timeouts) so that a
 * single flaky handshake is not reported as a certificate problem. Only results
 * with an `error` are retried - a certificate that was read is never re-read.
 */
export async function checkCertificateWithRetry(
  domain: string,
  attempts: number,
  check: (domain: string) => Promise<CertResult> = checkCertificate,
  delayMs = 2_000,
): Promise<CertResult> {
  let result = await check(domain);
  for (let attempt = 1; result.error && attempt < attempts; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
    result = await check(domain);
  }
  return result;
}

export async function checkDomains(
  domains: string[],
  attempts: number,
): Promise<CertResult[]> {
  const results: CertResult[] = [];
  for (const domain of domains) {
    results.push(await checkCertificateWithRetry(domain, attempts));
  }
  return results;
}

// ── Evaluation ──────────────────────────────────────────────────────────────

/**
 * Split results into "expiring" (a certificate was read and it is expired or
 * inside the threshold) and "unreachable" (nothing could be read). Keeping
 * these apart is what lets callers name the exact domains that need renewal
 * instead of reporting a bare "unknown".
 */
export function summarizeResults(
  results: CertResult[],
  thresholdDays: number,
  now: Date = new Date(),
  alertThresholdDays: number = Math.min(
    DEFAULT_ALERT_THRESHOLD_DAYS,
    thresholdDays,
  ),
): CertSummary {
  const expiringDomains: string[] = [];
  const alertDomains: string[] = [];
  const unreachableDomains: string[] = [];

  for (const r of results) {
    if (r.error || r.daysRemaining === null) {
      unreachableDomains.push(r.domain);
    } else if (r.daysRemaining <= thresholdDays) {
      expiringDomains.push(r.domain);
      if (r.daysRemaining <= alertThresholdDays) alertDomains.push(r.domain);
    }
  }

  return {
    thresholdDays,
    alertThresholdDays,
    checkedAt: now.toISOString(),
    domains: results.map((r) => r.domain),
    expiringDomains,
    alertDomains,
    unreachableDomains,
    results,
  };
}

export function exitCodeFor(summary: CertSummary): number {
  if (summary.expiringDomains.length > 0) return EXIT_EXPIRING;
  if (summary.unreachableDomains.length > 0) return EXIT_UNVERIFIED;
  return EXIT_OK;
}

// ── Alerting ────────────────────────────────────────────────────────────────

export interface AlertOutcome {
  channel: "pagerduty" | "slack";
  error: string | null;
}

const PAGERDUTY_EVENTS_URL = "https://events.pagerduty.com/v2/enqueue";

function describeExpiry(result: CertResult): string {
  return result.valid
    ? `expires in ${result.daysRemaining} day(s), on ${result.expiresAt}`
    : `expired on ${result.expiresAt}`;
}

async function postJson(url: string, body: unknown): Promise<void> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
}

/**
 * Alert operators about every domain in `summary.alertDomains`, on each channel
 * that is configured. A channel that fails is reported in its outcome and does
 * not stop the others. Returns an empty list when there was nothing to send.
 */
export async function sendAlerts(
  summary: CertSummary,
  env: NodeJS.ProcessEnv = process.env,
  post: (url: string, body: unknown) => Promise<void> = postJson,
): Promise<AlertOutcome[]> {
  const due = summary.results.filter((r) =>
    summary.alertDomains.includes(r.domain),
  );
  if (due.length === 0) return [];

  const outcomes: AlertOutcome[] = [];
  const attempt = async (
    channel: AlertOutcome["channel"],
    send: () => Promise<unknown>,
  ): Promise<void> => {
    try {
      await send();
      outcomes.push({ channel, error: null });
    } catch (err) {
      outcomes.push({ channel, error: errorMessage(err) });
    }
  };

  const routingKey = env.PAGERDUTY_INTEGRATION_KEY;
  if (routingKey) {
    await attempt("pagerduty", () =>
      Promise.all(
        due.map((r) =>
          post(PAGERDUTY_EVENTS_URL, {
            routing_key: routingKey,
            event_action: "trigger",
            // Stable per domain, so repeated runs update one incident
            dedup_key: `ssl-cert-expiry:${r.domain}`,
            payload: {
              summary: `TLS certificate for ${r.domain} ${describeExpiry(r)}`,
              timestamp: summary.checkedAt,
              severity: r.valid ? "error" : "critical",
              source: r.domain,
              custom_details: {
                days_remaining: r.daysRemaining,
                expires_at: r.expiresAt,
                issuer: r.issuer,
              },
            },
          }),
        ),
      ),
    );
  }

  const slackUrl = env.SLACK_WEBHOOK_URL;
  if (slackUrl) {
    const lines = due.map((r) => `• \`${r.domain}\` ${describeExpiry(r)}`);
    await attempt("slack", () =>
      post(slackUrl, {
        text: `:rotating_light: TLS certificates need renewal (${summary.alertThresholdDays} days or less):\n${lines.join("\n")}`,
      }),
    );
  }

  return outcomes;
}

/** Log alert outcomes to stderr, which keeps --json output on stdout clean. */
export function logAlertOutcomes(
  prefix: string,
  summary: CertSummary,
  outcomes: AlertOutcome[],
): void {
  if (summary.alertDomains.length > 0 && outcomes.length === 0) {
    console.error(
      `${prefix} No alert channel configured; set PAGERDUTY_INTEGRATION_KEY or SLACK_WEBHOOK_URL to notify operators.`,
    );
  }
  for (const { channel, error } of outcomes) {
    console.error(
      error
        ? `${prefix} Failed to send ${channel} alert: ${error}`
        : `${prefix} Sent ${channel} alert for: ${summary.alertDomains.join(", ")}`,
    );
  }
}

// ── Output ──────────────────────────────────────────────────────────────────

function printReport(summary: CertSummary): void {
  const {
    thresholdDays,
    alertThresholdDays,
    results,
    expiringDomains,
    alertDomains,
    unreachableDomains,
  } = summary;

  console.log(`\n🔒 Certificate Expiry Check`);
  console.log(
    `   Threshold: ${thresholdDays} days (alert at ${alertThresholdDays})`,
  );
  console.log(`   Domains:   ${results.length}\n`);

  for (const result of results) {
    const { domain } = result;
    if (result.error) {
      console.log(`  ❌  ${domain}`);
      console.log(`      Error: ${result.error}\n`);
    } else if (expiringDomains.includes(domain)) {
      console.log(`  ⚠️  ${domain}`);
      console.log(
        `      Expires: ${result.expiresAt}  (${result.daysRemaining} days remaining)`,
      );
      console.log(`      Issuer:  ${result.issuer}\n`);
    } else {
      console.log(`  ✅  ${domain}`);
      console.log(
        `      Expires: ${result.expiresAt}  (${result.daysRemaining} days remaining)`,
      );
      console.log(`      Issuer:  ${result.issuer}\n`);
    }
  }

  if (expiringDomains.length > 0) {
    console.log(
      `\n🚨 ${expiringDomains.length} certificate(s) expired or expiring within ${thresholdDays} days: ${expiringDomains.join(", ")}`,
    );
  }
  if (alertDomains.length > 0) {
    console.log(
      `   Urgent, ${alertThresholdDays} days or less: ${alertDomains.join(", ")}`,
    );
  }
  if (unreachableDomains.length > 0) {
    console.log(
      `\n❌ ${unreachableDomains.length} domain(s) could not be checked: ${unreachableDomains.join(", ")}`,
    );
  }
  if (expiringDomains.length === 0 && unreachableDomains.length === 0) {
    console.log(
      `\n✅ All ${results.length} certificates are valid for > ${thresholdDays} days.\n`,
    );
  } else {
    console.log("");
  }
}

// ── Main ────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const options = parseArgs();

  const summary = summarizeResults(
    await checkDomains(options.domains, options.attempts),
    options.thresholdDays,
    new Date(),
    options.alertThresholdDays,
  );

  if (options.json) {
    // stdout carries only the JSON document so it can be redirected to a file.
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    printReport(summary);
  }

  if (options.alert) {
    logAlertOutcomes("[cert-check]", summary, await sendAlerts(summary));
  }

  // exitCode (not exit) lets buffered stdout flush before the process ends.
  process.exitCode = exitCodeFor(summary);
}

if (require.main === module) {
  main().catch((err) => {
    console.error("[cert-check] Unexpected error:", err);
    process.exit(EXIT_CONFIG_ERROR);
  });
}
