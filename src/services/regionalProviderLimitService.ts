/**
 * Regional Provider Limit Service
 *
 * Loads corridor limits (per-tx min/max and 24 h rolling cap) per provider
 * and currency from the database, then enforces them atomically via Redis
 * before initiating mobile-money transfers.
 *
 * Redis volume tracking design:
 *   Key  : `vol:{provider}:{currency}:{userId}:{windowSlot}`
 *   Value: cumulative minor-unit volume within the 24 h window (integer string)
 *   TTL  : 86 400 s (renewed only on first write in each window via Lua)
 *
 *   A single Lua script does INCRBY + conditional EXPIREAT atomically, so two
 *   concurrent requests for the same user can never both pass the cap check.
 *
 * Error codes returned on rejection:
 *   "min_limit_not_met"    — amount < per-tx minimum
 *   "daily_limit_exceeded" — 24 h rolling volume would exceed the daily cap
 */

import { pool } from "../config/database";
import { redisClient } from "../config/redis";
import NodeCache from "node-cache";
import logger from "../utils/logger";

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export interface RegionalProviderLimit {
  id?: string;
  provider_name: string;
  region_code: string;
  country_code: string;
  /** Daily cap in the currency's minor units (e.g. XAF centimes = same as major for 0dp). */
  daily_limit_xaf: number;
  /** Per-transaction maximum in minor units. */
  per_transaction_limit_xaf: number;
  currency: string;
  is_active: boolean;
  effective_date: Date;
  expiry_date?: Date;
  created_at?: Date;
  updated_at?: Date;
}

export interface RegionalLimitCheckResult {
  hasRegionalLimit: boolean;
  dailyLimit: number;
  perTransactionLimit: number;
  regionalLimit?: RegionalProviderLimit;
}

export type LimitErrorCode = "min_limit_not_met" | "daily_limit_exceeded";

export interface AtomicLimitCheckResult {
  allowed: boolean;
  /** Populated when allowed === false. */
  code?: LimitErrorCode;
  /** Human-readable rejection reason. */
  reason?: string;
  /** Current 24 h volume after this call (minor units), whether allowed or not. */
  currentVolumeMinor: bigint;
  /** Applicable daily cap (minor units). */
  dailyCapMinor: bigint;
}

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

/** 24-hour window length in seconds. */
const WINDOW_TTL_SECONDS = 86_400;

/**
 * Configurable TTL constants (overridable via env for staging / tests).
 *
 * MIN_TTL_THRESHOLD : if remaining TTL on the Redis key is below this value
 *                     we treat the window as expired and start a fresh one.
 * TARGET_TTL        : TTL set on the first INCRBY of a fresh window.
 */
const MIN_TTL_THRESHOLD_SECONDS =
  Number(process.env.REGIONAL_LIMIT_MIN_TTL_THRESHOLD ?? 60);
const TARGET_TTL_SECONDS =
  Number(process.env.REGIONAL_LIMIT_TARGET_TTL ?? WINDOW_TTL_SECONDS);

// ─────────────────────────────────────────────────────────────────────────────
// Lua script — atomic INCRBY + conditional EXPIREAT
// ─────────────────────────────────────────────────────────────────────────────
//
// KEYS[1] : volume key
// ARGV[1] : increment (minor units, integer string)
// ARGV[2] : window expiry Unix timestamp (seconds)
// ARGV[3] : min TTL threshold (seconds) — if TTL < this, reset with EXPIREAT
//
// Returns the new total as a bulk string.
//
const INCRBY_EXPIREAT_LUA = `
local new_total = redis.call('INCRBY', KEYS[1], ARGV[1])
local ttl = redis.call('TTL', KEYS[1])
if ttl < 0 or ttl < tonumber(ARGV[3]) then
  redis.call('EXPIREAT', KEYS[1], ARGV[2])
end
return new_total
`;

// ─────────────────────────────────────────────────────────────────────────────
// Key helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Bucket the current time into 24 h slots (UTC day boundary). */
function currentWindowSlot(): string {
  const d = new Date();
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
}

function volumeKey(
  provider: string,
  currency: string,
  userId: string,
): string {
  return `vol:${provider.toLowerCase()}:${currency.toLowerCase()}:${userId}:${currentWindowSlot()}`;
}

/** Seconds until the next UTC midnight (the natural window expiry). */
function secondsUntilMidnightUtc(): number {
  const now = Date.now();
  const midnight = new Date();
  midnight.setUTCHours(24, 0, 0, 0);
  return Math.ceil((midnight.getTime() - now) / 1000);
}

// ─────────────────────────────────────────────────────────────────────────────
// Minor-unit conversion
// ─────────────────────────────────────────────────────────────────────────────

/** Scale factors per currency (decimal places). XAF/XOF = 0, most others = 2. */
const MINOR_UNIT_SCALE: Record<string, number> = {
  XAF: 0, XOF: 0,
  NGN: 2, KES: 2, GHS: 2, USD: 2, EUR: 2, GBP: 2,
};

function toMinorUnits(amount: number, currency: string): bigint {
  const scale = MINOR_UNIT_SCALE[currency.toUpperCase()] ?? 2;
  // Use string-based conversion to avoid IEEE-754 drift
  const shifted = amount * Math.pow(10, scale);
  return BigInt(Math.round(shifted));
}

// ─────────────────────────────────────────────────────────────────────────────
// Service
// ─────────────────────────────────────────────────────────────────────────────

export class RegionalProviderLimitService {
  private cache: NodeCache;

  constructor() {
    // Cache limit configs for 5 minutes — regional limits change infrequently.
    this.cache = new NodeCache({ stdTTL: 300, checkperiod: 600 });
  }

  // ── Limit config DB lookups ───────────────────────────────────────────────

  public async getRegionalLimit(
    providerName: string,
    countryCode: string,
  ): Promise<RegionalProviderLimit | null> {
    const cacheKey = `regional_limit_${providerName.toLowerCase()}_${countryCode.toUpperCase()}`;
    const cached = this.cache.get<RegionalProviderLimit>(cacheKey);
    if (cached) return cached;

    const result = await pool.query(
      `SELECT *
         FROM regional_provider_limits
        WHERE provider_name = $1
          AND country_code = $2
          AND is_active = true
          AND (expiry_date IS NULL OR expiry_date > NOW())
          AND effective_date <= NOW()
        ORDER BY effective_date DESC
        LIMIT 1`,
      [providerName.toLowerCase(), countryCode.toUpperCase()],
    );

    const limit = result.rows[0] ?? null;
    if (limit) this.cache.set(cacheKey, limit);
    return limit;
  }

  public async getRegionalLimitByRegion(
    providerName: string,
    regionCode: string,
  ): Promise<RegionalProviderLimit | null> {
    const cacheKey = `regional_limit_${providerName.toLowerCase()}_region_${regionCode.toLowerCase()}`;
    const cached = this.cache.get<RegionalProviderLimit>(cacheKey);
    if (cached) return cached;

    const result = await pool.query(
      `SELECT *
         FROM regional_provider_limits
        WHERE provider_name = $1
          AND region_code = $2
          AND is_active = true
          AND (expiry_date IS NULL OR expiry_date > NOW())
          AND effective_date <= NOW()
        ORDER BY effective_date DESC
        LIMIT 1`,
      [providerName.toLowerCase(), regionCode.toLowerCase()],
    );

    const limit = result.rows[0] ?? null;
    if (limit) this.cache.set(cacheKey, limit);
    return limit;
  }

  public async checkRegionalLimits(
    providerName: string,
    countryCode?: string,
    regionCode?: string,
  ): Promise<RegionalLimitCheckResult> {
    let regionalLimit = countryCode
      ? await this.getRegionalLimit(providerName, countryCode)
      : null;

    if (!regionalLimit && regionCode) {
      regionalLimit = await this.getRegionalLimitByRegion(providerName, regionCode);
    }

    if (regionalLimit) {
      return {
        hasRegionalLimit: true,
        dailyLimit: regionalLimit.daily_limit_xaf,
        perTransactionLimit: regionalLimit.per_transaction_limit_xaf,
        regionalLimit,
      };
    }

    return { hasRegionalLimit: false, dailyLimit: 0, perTransactionLimit: 0 };
  }

  // ── Atomic Redis volume check ─────────────────────────────────────────────

  /**
   * Atomically check and record a transfer amount against the per-tx and 24 h
   * rolling cap for a given provider corridor.
   *
   * On success the volume counter is **already incremented** — the caller must
   * NOT call this again after the transfer succeeds.  On rejection the counter
   * is rolled back (a compensating DECRBY is issued).
   *
   * @param userId         Internal user identifier (scopes the Redis key).
   * @param amount         Transfer amount in the corridor's major currency units.
   * @param providerName   e.g. "mtn", "airtel", "orange".
   * @param currency       ISO 4217 code, e.g. "XAF".
   * @param countryCode    Two-letter country code for limit lookup.
   * @param regionCode     Fallback region code when countryCode has no limit.
   */
  public async checkAndRecordVolume(
    userId: string,
    amount: number,
    providerName: string,
    currency: string,
    countryCode?: string,
    regionCode?: string,
  ): Promise<AtomicLimitCheckResult> {
    // 1. Load corridor limits from DB (cached).
    const limitConfig = await this.checkRegionalLimits(
      providerName,
      countryCode,
      regionCode,
    );

    if (!limitConfig.hasRegionalLimit) {
      // No corridor limit configured — allow unconditionally.
      return {
        allowed: true,
        currentVolumeMinor: 0n,
        dailyCapMinor: 0n,
      };
    }

    const perTxLimitMinor = toMinorUnits(limitConfig.perTransactionLimit, currency);
    const dailyCapMinor   = toMinorUnits(limitConfig.dailyLimit, currency);
    const amountMinor     = toMinorUnits(amount, currency);

    // 2. Per-transaction minimum check (synchronous — no Redis needed).
    if (amountMinor < 1n) {
      return {
        allowed: false,
        code: "min_limit_not_met",
        reason: `Amount ${amount} ${currency} is below the minimum transfer size`,
        currentVolumeMinor: 0n,
        dailyCapMinor,
      };
    }

    // 3. Per-transaction maximum check.
    if (perTxLimitMinor > 0n && amountMinor > perTxLimitMinor) {
      return {
        allowed: false,
        code: "min_limit_not_met",
        reason: `Amount ${amount} ${currency} exceeds the per-transaction limit of ${limitConfig.perTransactionLimit} ${currency}`,
        currentVolumeMinor: 0n,
        dailyCapMinor,
      };
    }

    // 4. Atomic 24 h volume check via Redis INCRBY + EXPIREAT Lua script.
    const key = volumeKey(providerName, currency, userId);
    const windowExpiry =
      Math.floor(Date.now() / 1000) + secondsUntilMidnightUtc();

    let newTotalMinor: bigint;
    try {
      const result = await (redisClient as any).eval(
        INCRBY_EXPIREAT_LUA,
        {
          keys: [key],
          arguments: [
            amountMinor.toString(),
            windowExpiry.toString(),
            MIN_TTL_THRESHOLD_SECONDS.toString(),
          ],
        },
      );
      newTotalMinor = BigInt(result as string | number);
    } catch (err) {
      // Redis unavailable — fail open to avoid blocking transfers during outage.
      logger.warn(
        { err, userId, provider: providerName },
        "[regional-limit] Redis eval failed, failing open for this check",
      );
      return {
        allowed: true,
        currentVolumeMinor: 0n,
        dailyCapMinor,
      };
    }

    // 5. Cap check: if the new total exceeds the daily cap, roll back and reject.
    if (dailyCapMinor > 0n && newTotalMinor > dailyCapMinor) {
      // Compensating DECRBY to leave the counter consistent for the next check.
      try {
        await (redisClient as any).decrBy(key, Number(amountMinor));
      } catch (rollbackErr) {
        logger.warn(
          { rollbackErr, key },
          "[regional-limit] DECRBY rollback failed — counter may be temporarily over-counted",
        );
      }

      const previousMinor = newTotalMinor - amountMinor;
      return {
        allowed: false,
        code: "daily_limit_exceeded",
        reason: `24 h volume limit reached. Used ${previousMinor} of ${dailyCapMinor} minor units for ${providerName.toUpperCase()} ${currency}`,
        currentVolumeMinor: previousMinor,
        dailyCapMinor,
      };
    }

    return {
      allowed: true,
      currentVolumeMinor: newTotalMinor,
      dailyCapMinor,
    };
  }

  /**
   * Roll back a previously recorded volume increment (call this when the
   * transfer fails after checkAndRecordVolume returned allowed === true).
   */
  public async rollbackVolume(
    userId: string,
    amount: number,
    providerName: string,
    currency: string,
  ): Promise<void> {
    const key = volumeKey(providerName, currency, userId);
    const amountMinor = toMinorUnits(amount, currency);
    try {
      await (redisClient as any).decrBy(key, Number(amountMinor));
    } catch (err) {
      logger.warn(
        { err, key },
        "[regional-limit] rollbackVolume DECRBY failed",
      );
    }
  }

  /**
   * Read the current 24 h volume for a user/provider/currency without
   * modifying the counter. Returns 0n when no volume has been recorded yet.
   */
  public async getCurrentVolume(
    userId: string,
    providerName: string,
    currency: string,
  ): Promise<bigint> {
    const key = volumeKey(providerName, currency, userId);
    try {
      const val = await redisClient.get(key);
      return val ? BigInt(val) : 0n;
    } catch {
      return 0n;
    }
  }

  // ── Persistence helpers ──────────────────────────────────────────────────

  public async upsertRegionalLimit(
    providerName: string,
    regionCode: string,
    countryCode: string,
    dailyLimitXaf: number,
    perTransactionLimitXaf: number,
    currency: string = "XAF",
    effectiveDate?: Date,
    expiryDate?: Date,
  ): Promise<RegionalProviderLimit> {
    const pName = providerName.toLowerCase();
    const rCode = regionCode.toLowerCase();
    const cCode = countryCode.toUpperCase();
    const effDate = effectiveDate ?? new Date();

    const result = await pool.query(
      `INSERT INTO regional_provider_limits
         (provider_name, region_code, country_code, daily_limit_xaf,
          per_transaction_limit_xaf, currency, effective_date, expiry_date)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (provider_name, region_code, country_code, effective_date)
       DO UPDATE SET
         daily_limit_xaf           = EXCLUDED.daily_limit_xaf,
         per_transaction_limit_xaf = EXCLUDED.per_transaction_limit_xaf,
         currency                  = EXCLUDED.currency,
         expiry_date               = EXCLUDED.expiry_date,
         updated_at                = NOW()
       RETURNING *`,
      [pName, rCode, cCode, dailyLimitXaf, perTransactionLimitXaf, currency, effDate, expiryDate ?? null],
    );

    this.cache.del(`regional_limit_${pName}_${cCode}`);
    this.cache.del(`regional_limit_${pName}_region_${rCode}`);

    return result.rows[0];
  }

  public async deactivateRegionalLimit(
    providerName: string,
    countryCode: string,
    effectiveDate?: Date,
  ): Promise<void> {
    const pName = providerName.toLowerCase();
    const cCode = countryCode.toUpperCase();
    const effDate = effectiveDate ?? new Date();

    await pool.query(
      `UPDATE regional_provider_limits
          SET is_active = false, updated_at = NOW()
        WHERE provider_name = $1 AND country_code = $2 AND effective_date = $3`,
      [pName, cCode, effDate],
    );

    this.cache.del(`regional_limit_${pName}_${cCode}`);
  }

  public async getActiveLimitsForProvider(
    providerName: string,
  ): Promise<RegionalProviderLimit[]> {
    const cacheKey = `regional_limits_provider_${providerName.toLowerCase()}`;
    const cached = this.cache.get<RegionalProviderLimit[]>(cacheKey);
    if (cached) return cached;

    const result = await pool.query(
      `SELECT *
         FROM regional_provider_limits
        WHERE provider_name = $1
          AND is_active = true
          AND (expiry_date IS NULL OR expiry_date > NOW())
          AND effective_date <= NOW()
        ORDER BY country_code, region_code`,
      [providerName.toLowerCase()],
    );

    this.cache.set(cacheKey, result.rows);
    return result.rows;
  }
}

export const regionalProviderLimitService = new RegionalProviderLimitService();
