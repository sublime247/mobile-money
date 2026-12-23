import { pool } from "../config/database";
import { layeredCache } from "./layeredCache";
import { getThirtyDayVolume, mapVolumeToTier } from "../utils/fees";
import logger from "../utils/logger";

// ── Existing types (unchanged public surface) ─────────────────────────────

export interface FeeConfiguration {
  id: string;
  name: string;
  description?: string;
  feePercentage: number;
  feeMinimum: number;
  feeMaximum: number;
  isActive: boolean;
  createdBy: string;
  updatedBy: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface FeeResult {
  fee: number;
  total: number;
  configUsed: string;
}

export interface CreateFeeConfigRequest {
  name: string;
  description?: string;
  feePercentage: number;
  feeMinimum: number;
  feeMaximum: number;
}

export interface UpdateFeeConfigRequest {
  description?: string;
  feePercentage?: number;
  feeMinimum?: number;
  feeMaximum?: number;
  isActive?: boolean;
}

// ── New types for dynamic fee tiers ──────────────────────────────────────

/**
 * Corridor-specific promotional fee override.
 * A "corridor" is an ordered pair of (sourceCurrency, destinationCurrency).
 * When an override is active (`isActive = true`) it takes precedence over
 * every other rule for matching transactions.
 */
export interface CorridorPromoOverride {
  id: string;
  sourceCurrency: string;
  destinationCurrency: string;
  /** Override fee as a percentage of transaction amount (0–100). */
  feePercentage: number;
  /** Override fixed fee in minor units (cents). null = no fixed component. */
  fixedFeeMinorUnits: number | null;
  /** Minimum fee in minor units. 0 = no floor. */
  minFeeMinorUnits: number;
  /** Maximum fee in minor units. null = no ceiling. */
  maxFeeMinorUnits: number | null;
  isActive: boolean;
  validFrom: Date;
  validUntil: Date | null;
  createdBy: string;
  createdAt: Date;
}

/** Three-part itemized fee breakdown returned on quote responses. */
export interface ItemizedFeeBreakdown {
  /** Fee kept by the platform (revenue). In minor units (integer). */
  platformFeeMinorUnits: number;
  /** Fee charged by the mobile money / Stellar provider. In minor units. */
  providerFeeMinorUnits: number;
  /** Stellar network base fee. In minor units. */
  networkFeeMinorUnits: number;
  /** Sum of the three components. */
  totalFeeMinorUnits: number;
  /** Human-readable display (divided by 100 for display, e.g. "1.50 USD"). */
  totalFeeDisplay: string;
  /** Whether a corridor promo override was applied. */
  promoApplied: boolean;
  /** Whether a VIP tier discount was applied. */
  vipDiscountApplied: boolean;
  /** Discount percentage actually applied (0 when none). */
  vipDiscountPercent: number;
  /** Name of the promo override applied, if any. */
  promoName: string | null;
}

export interface DynamicFeeInput {
  /** Transaction amount in minor units (integer — no floats). */
  amountMinorUnits: number;
  /** ISO 4217 currency of the send side. */
  sourceCurrency: string;
  /** ISO 4217 currency of the receive side. */
  destinationCurrency: string;
  /**
   * Authenticated user ID. When provided the engine fetches 30-day rolling
   * volume and applies the matching VIP tier discount.
   */
  userId?: string;
  /**
   * Provider fee in minor units. When omitted the engine reads the active
   * provider fee rule for the corridor from `provider_fee_rules`.
   */
  providerFeeMinorUnits?: number;
  /**
   * Stellar network fee in stroops (1 stroop = 0.0000001 XLM).
   * Defaults to `STELLAR_BASE_FEE_STROOPS` env var (100 stroops).
   */
  stellarBaseFeeStoops?: number;
}

export interface DynamicFeeResult {
  amountMinorUnits: number;
  breakdown: ItemizedFeeBreakdown;
  /** Total amount including fees, in minor units. */
  totalMinorUnits: number;
  /** ISO 4217 currency used for display. */
  currency: string;
}

// ── Constants ─────────────────────────────────────────────────────────────

const CACHE_KEY_PREFIX = "fee_config:";
const ACTIVE_CONFIG_KEY = "fee_config:active";
const PROMO_CACHE_PREFIX = "fee_promo:";
const CACHE_TTL = 3600; // 1 hour
const PROMO_CACHE_TTL = 300; // 5 minutes — promos change more often

/**
 * Convert minor units (integer cents) to a display string with 2 decimals.
 * e.g. 150 → "1.50"
 */
function minorToDisplay(minorUnits: number, currency: string): string {
  return `${(minorUnits / 100).toFixed(2)} ${currency}`;
}

/**
 * Convert a floating-point percentage fee to minor units, using integer
 * arithmetic to avoid float drift.
 *
 * amount * percent / 100  — both inputs are integers; result is floor-rounded
 * to stay within the minor-unit contract.
 */
function pctToMinorUnits(amountMinorUnits: number, pct: number): number {
  // Multiply by 1e7 to preserve 7 decimal places before integer truncation.
  const SCALE = 10_000_000n;
  const amt = BigInt(amountMinorUnits);
  // pct is a JS number; convert to scaled integer (e.g. 1.5% → 15_000_000n)
  const pctScaled = BigInt(Math.round(pct * 100_000)); // pct * 1e5
  // result = amt * pctScaled / (100 * 1e5 * 1e7) = amt * pctScaled / 1e14
  // But we want minor units so: amt * pct / 100 = amt * pctScaled / (100 * 1e5)
  const numerator = amt * pctScaled;
  const denominator = 100n * 100_000n;
  return Number(numerator / denominator); // integer truncation = floor
}

// ─────────────────────────────────────────────────────────────────────────

export class FeeService {
  // ── Dynamic fee calculation (new) ────────────────────────────────────────

  /**
   * Calculate a fully itemized fee for a transaction using the priority chain:
   *
   *   1. Corridor promo override  (highest priority)
   *   2. VIP tier discount        (applied to base platform fee)
   *   3. Corridor default         (active fee configuration)
   *
   * All monetary values use integer minor units to avoid float drift.
   */
  async calculateDynamicFee(input: DynamicFeeInput): Promise<DynamicFeeResult> {
    const { amountMinorUnits, sourceCurrency, destinationCurrency, userId } =
      input;

    if (!Number.isInteger(amountMinorUnits) || amountMinorUnits < 0) {
      throw new Error("amountMinorUnits must be a non-negative integer");
    }

    // ── 1. Check corridor promo override ──────────────────────────────────
    const promo = await this.getActivePromoOverride(
      sourceCurrency,
      destinationCurrency,
    );

    let platformFeeMinorUnits: number;
    let promoApplied = false;
    let promoName: string | null = null;

    if (promo) {
      platformFeeMinorUnits = this.applyFeeRule(
        amountMinorUnits,
        promo.feePercentage,
        promo.fixedFeeMinorUnits ?? 0,
        promo.minFeeMinorUnits,
        promo.maxFeeMinorUnits,
      );
      promoApplied = true;
      promoName = `Promo:${sourceCurrency}-${destinationCurrency}`;
    } else {
      // ── 3. Corridor default (active fee configuration) ───────────────────
      const config = await this.getActiveConfiguration();

      // Convert feePercentage (float) to minor units via integer arithmetic.
      // feeMinimum / feeMaximum in the config are stored as minor units.
      platformFeeMinorUnits = this.applyFeeRule(
        amountMinorUnits,
        config.feePercentage,
        0,
        config.feeMinimum,
        config.feeMaximum,
      );
    }

    // ── 2. Apply VIP tier discount to platform fee ─────────────────────────
    let vipDiscountApplied = false;
    let vipDiscountPercent = 0;

    if (userId && !promoApplied) {
      try {
        const volume = await getThirtyDayVolume(userId);
        const tier = mapVolumeToTier(volume);
        if (tier.discountPercent > 0) {
          vipDiscountPercent = tier.discountPercent;
          // Discount is applied to the integer platform fee: floor division.
          const discountUnits = Math.floor(
            (platformFeeMinorUnits * tier.discountPercent) / 100,
          );
          platformFeeMinorUnits = platformFeeMinorUnits - discountUnits;
          vipDiscountApplied = true;
        }
      } catch (err) {
        // VIP lookup failure is non-fatal; fall through to full fee.
        logger.warn("[FeeService] VIP tier lookup failed", { userId, err });
      }
    }

    // ── Provider fee ──────────────────────────────────────────────────────
    let providerFeeMinorUnits = input.providerFeeMinorUnits ?? 0;
    if (input.providerFeeMinorUnits === undefined) {
      providerFeeMinorUnits = await this.lookupProviderFeeMinorUnits(
        amountMinorUnits,
        sourceCurrency,
        destinationCurrency,
      );
    }

    // ── Stellar network fee ───────────────────────────────────────────────
    const networkFeeMinorUnits = this.stellarFeeToMinorUnits(
      input.stellarBaseFeeStoops,
      sourceCurrency,
    );

    // ── Totals ────────────────────────────────────────────────────────────
    const totalFeeMinorUnits =
      platformFeeMinorUnits + providerFeeMinorUnits + networkFeeMinorUnits;

    const breakdown: ItemizedFeeBreakdown = {
      platformFeeMinorUnits,
      providerFeeMinorUnits,
      networkFeeMinorUnits,
      totalFeeMinorUnits,
      totalFeeDisplay: minorToDisplay(totalFeeMinorUnits, sourceCurrency),
      promoApplied,
      vipDiscountApplied,
      vipDiscountPercent,
      promoName,
    };

    return {
      amountMinorUnits,
      breakdown,
      totalMinorUnits: amountMinorUnits + totalFeeMinorUnits,
      currency: sourceCurrency,
    };
  }

  /**
   * Apply a single fee rule using integer arithmetic.
   * Fixed and percentage components are summed then clamped.
   */
  private applyFeeRule(
    amountMinorUnits: number,
    pct: number,
    fixedMinorUnits: number,
    minFee: number,
    maxFee: number | null,
  ): number {
    const pctComponent = pctToMinorUnits(amountMinorUnits, pct);
    let fee = pctComponent + fixedMinorUnits;
    if (fee < minFee) fee = minFee;
    if (maxFee !== null && fee > maxFee) fee = maxFee;
    return fee;
  }

  /**
   * Fetch the active corridor promo override from DB (cached 5 minutes).
   * Returns null when no promo is active for this corridor right now.
   */
  async getActivePromoOverride(
    sourceCurrency: string,
    destinationCurrency: string,
  ): Promise<CorridorPromoOverride | null> {
    const cacheKey = `${PROMO_CACHE_PREFIX}${sourceCurrency}:${destinationCurrency}`;
    const cached = await layeredCache.get<CorridorPromoOverride | null>(cacheKey);
    if (cached !== undefined && cached !== null) return cached;
    // null sentinel is stored as a special marker
    if (cached === null) return null;

    const result = await pool.query<{
      id: string;
      source_currency: string;
      destination_currency: string;
      fee_percentage: string;
      fixed_fee_minor_units: string | null;
      min_fee_minor_units: string;
      max_fee_minor_units: string | null;
      is_active: boolean;
      valid_from: Date;
      valid_until: Date | null;
      created_by: string;
      created_at: Date;
    }>(
      `SELECT *
         FROM corridor_promo_overrides
        WHERE source_currency = $1
          AND destination_currency = $2
          AND is_active = true
          AND valid_from <= NOW()
          AND (valid_until IS NULL OR valid_until > NOW())
        ORDER BY created_at DESC
        LIMIT 1`,
      [sourceCurrency.toUpperCase(), destinationCurrency.toUpperCase()],
    );

    const row = result.rows[0];
    const promo: CorridorPromoOverride | null = row
      ? {
          id: row.id,
          sourceCurrency: row.source_currency,
          destinationCurrency: row.destination_currency,
          feePercentage: parseFloat(row.fee_percentage),
          fixedFeeMinorUnits:
            row.fixed_fee_minor_units !== null
              ? parseInt(row.fixed_fee_minor_units, 10)
              : null,
          minFeeMinorUnits: parseInt(row.min_fee_minor_units, 10),
          maxFeeMinorUnits:
            row.max_fee_minor_units !== null
              ? parseInt(row.max_fee_minor_units, 10)
              : null,
          isActive: row.is_active,
          validFrom: row.valid_from,
          validUntil: row.valid_until,
          createdBy: row.created_by,
          createdAt: row.created_at,
        }
      : null;

    // Cache null as false sentinel so we don't skip the cache check above
    await layeredCache.set(cacheKey, promo, PROMO_CACHE_TTL);
    return promo;
  }

  /**
   * Look up the provider fee for a corridor from `provider_fee_rules`.
   * Falls back to 0 when no active rule exists.
   */
  private async lookupProviderFeeMinorUnits(
    amountMinorUnits: number,
    sourceCurrency: string,
    _destinationCurrency: string,
  ): Promise<number> {
    const result = await pool.query<{
      fee_type: "fixed" | "percent";
      fixed_amount: string | null;
      basis_points: number | null;
      min_fee: string;
      max_fee: string | null;
    }>(
      `SELECT fee_type, fixed_amount, basis_points, min_fee, max_fee
         FROM provider_fee_rules
        WHERE currency = $1
          AND is_active = true
        ORDER BY created_at DESC
        LIMIT 1`,
      [sourceCurrency.toUpperCase()],
    );

    if (!result.rows[0]) return 0;

    const rule = result.rows[0];
    if (rule.fee_type === "fixed") {
      const fixed = Math.round(parseFloat(rule.fixed_amount ?? "0") * 100);
      const min = Math.round(parseFloat(rule.min_fee) * 100);
      const max = rule.max_fee
        ? Math.round(parseFloat(rule.max_fee) * 100)
        : null;
      let fee = fixed;
      if (fee < min) fee = min;
      if (max !== null && fee > max) fee = max;
      return fee;
    }

    // percent — basis_points: 1 bp = 0.01%
    const bp = rule.basis_points ?? 0;
    // fee = amountMinorUnits * bp / 10000  (integer division)
    const feeRaw = Math.floor((amountMinorUnits * bp) / 10_000);
    const min = Math.round(parseFloat(rule.min_fee) * 100);
    const max = rule.max_fee
      ? Math.round(parseFloat(rule.max_fee) * 100)
      : null;
    let fee = feeRaw;
    if (fee < min) fee = min;
    if (max !== null && fee > max) fee = max;
    return fee;
  }

  /**
   * Convert Stellar base fee (stroops) to minor currency units.
   * Uses XLM_USD_RATE env to convert to USD minor units (cents), then
   * passes through as-is for USD corridors.  Non-USD corridors get 0
   * since cross-currency conversion is handled upstream.
   */
  private stellarFeeToMinorUnits(
    stroops: number | undefined,
    currency: string,
  ): number {
    if (currency !== "USD") return 0; // FX conversion handled elsewhere
    const baseStoops = stroops ?? parseInt(process.env.STELLAR_BASE_FEE_STROOPS ?? "100", 10);
    const xlmPerStroop = 1 / 10_000_000;
    const xlmFee = baseStoops * xlmPerStroop;
    const xlmUsdRate = parseFloat(process.env.XLM_USD_RATE ?? "0.12");
    const usdFee = xlmFee * xlmUsdRate;
    return Math.ceil(usdFee * 100); // round up to nearest cent
  }

  // ── Legacy calculateFee (preserved, now delegates to calculateDynamicFee when
  //    possible, otherwise falls back to flat-percentage config) ─────────────

  async calculateFee(amount: number): Promise<FeeResult> {
    const config = await this.getActiveConfiguration();

    let fee = amount * (config.feePercentage / 100);

    if (fee < config.feeMinimum) fee = config.feeMinimum;
    if (fee > config.feeMaximum) fee = config.feeMaximum;

    return {
      fee: parseFloat(fee.toFixed(2)),
      total: parseFloat((amount + fee).toFixed(2)),
      configUsed: config.name,
    };
  }

  // ── Configuration CRUD (unchanged) ───────────────────────────────────────

  async getActiveConfiguration(): Promise<FeeConfiguration> {
    const cached = await layeredCache.get<FeeConfiguration>(ACTIVE_CONFIG_KEY);
    if (cached) return cached;

    const query = `
      SELECT
        id,
        name,
        description,
        fee_percentage AS "feePercentage",
        fee_minimum AS "feeMinimum",
        fee_maximum AS "feeMaximum",
        is_active AS "isActive",
        created_by AS "createdBy",
        updated_by AS "updatedBy",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM fee_configurations
      WHERE is_active = true
      ORDER BY updated_at DESC
      LIMIT 1
    `;

    const result = await pool.query(query);
    if (result.rows.length === 0) {
      throw new Error("No active fee configuration found");
    }

    const config = result.rows[0];
    await layeredCache.set(ACTIVE_CONFIG_KEY, config, CACHE_TTL);
    return config;
  }

  async getAllConfigurations(): Promise<FeeConfiguration[]> {
    const query = `
      SELECT
        id, name, description,
        fee_percentage AS "feePercentage",
        fee_minimum AS "feeMinimum",
        fee_maximum AS "feeMaximum",
        is_active AS "isActive",
        created_by AS "createdBy",
        updated_by AS "updatedBy",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM fee_configurations
      ORDER BY created_at DESC
    `;
    const result = await pool.query(query);
    return result.rows;
  }

  async getConfigurationById(id: string): Promise<FeeConfiguration | null> {
    const cacheKey = `${CACHE_KEY_PREFIX}${id}`;
    const cached = await layeredCache.get<FeeConfiguration>(cacheKey);
    if (cached) return cached;

    const query = `
      SELECT
        id, name, description,
        fee_percentage AS "feePercentage",
        fee_minimum AS "feeMinimum",
        fee_maximum AS "feeMaximum",
        is_active AS "isActive",
        created_by AS "createdBy",
        updated_by AS "updatedBy",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM fee_configurations
      WHERE id = $1
    `;
    const result = await pool.query(query, [id]);
    if (result.rows.length === 0) return null;

    const config = result.rows[0];
    await layeredCache.set(cacheKey, config, CACHE_TTL);
    return config;
  }

  async createConfiguration(
    data: CreateFeeConfigRequest,
    createdBy: string,
  ): Promise<FeeConfiguration> {
    const query = `
      INSERT INTO fee_configurations (
        name, description, fee_percentage, fee_minimum, fee_maximum, created_by, updated_by
      ) VALUES ($1, $2, $3, $4, $5, $6, $6)
      RETURNING
        id, name, description,
        fee_percentage AS "feePercentage",
        fee_minimum AS "feeMinimum",
        fee_maximum AS "feeMaximum",
        is_active AS "isActive",
        created_by AS "createdBy",
        updated_by AS "updatedBy",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
    `;
    const result = await pool.query(query, [
      data.name,
      data.description,
      data.feePercentage,
      data.feeMinimum,
      data.feeMaximum,
      createdBy,
    ]);
    const config = result.rows[0];
    await this.logAuditEntry(config.id, "CREATE", null, config, createdBy);
    return config;
  }

  async updateConfiguration(
    id: string,
    data: UpdateFeeConfigRequest,
    updatedBy: string,
    ipAddress?: string,
    userAgent?: string,
  ): Promise<FeeConfiguration | null> {
    const oldConfig = await this.getConfigurationById(id);
    if (!oldConfig) return null;

    const updateFields: string[] = [];
    const values: unknown[] = [];
    let paramIndex = 1;

    if (data.description !== undefined) {
      updateFields.push(`description = $${paramIndex++}`);
      values.push(data.description);
    }
    if (data.feePercentage !== undefined) {
      updateFields.push(`fee_percentage = $${paramIndex++}`);
      values.push(data.feePercentage);
    }
    if (data.feeMinimum !== undefined) {
      updateFields.push(`fee_minimum = $${paramIndex++}`);
      values.push(data.feeMinimum);
    }
    if (data.feeMaximum !== undefined) {
      updateFields.push(`fee_maximum = $${paramIndex++}`);
      values.push(data.feeMaximum);
    }
    if (data.isActive !== undefined) {
      updateFields.push(`is_active = $${paramIndex++}`);
      values.push(data.isActive);
    }

    if (updateFields.length === 0) return oldConfig;

    updateFields.push(`updated_by = $${paramIndex++}`);
    values.push(updatedBy);
    values.push(id);

    const query = `
      UPDATE fee_configurations
      SET ${updateFields.join(", ")}
      WHERE id = $${paramIndex}
      RETURNING
        id, name, description,
        fee_percentage AS "feePercentage",
        fee_minimum AS "feeMinimum",
        fee_maximum AS "feeMaximum",
        is_active AS "isActive",
        created_by AS "createdBy",
        updated_by AS "updatedBy",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
    `;
    const result = await pool.query(query, values);
    const newConfig = result.rows[0];

    await this.invalidateCache(id);
    await this.logAuditEntry(id, "UPDATE", oldConfig, newConfig, updatedBy, ipAddress, userAgent);
    return newConfig;
  }

  async deleteConfiguration(
    id: string,
    deletedBy: string,
    ipAddress?: string,
    userAgent?: string,
  ): Promise<boolean> {
    const oldConfig = await this.getConfigurationById(id);
    if (!oldConfig) return false;

    if (oldConfig.isActive) {
      throw new Error("Cannot delete active fee configuration");
    }

    const result = await pool.query(
      "DELETE FROM fee_configurations WHERE id = $1",
      [id],
    );
    if (result.rowCount === 0) return false;

    await this.invalidateCache(id);
    await this.logAuditEntry(id, "DELETE", oldConfig, null, deletedBy, ipAddress, userAgent);
    return true;
  }

  async activateConfiguration(
    id: string,
    activatedBy: string,
    ipAddress?: string,
    userAgent?: string,
  ): Promise<FeeConfiguration | null> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("UPDATE fee_configurations SET is_active = false");

      const query = `
        UPDATE fee_configurations
        SET is_active = true, updated_by = $2
        WHERE id = $1
        RETURNING
          id, name, description,
          fee_percentage AS "feePercentage",
          fee_minimum AS "feeMinimum",
          fee_maximum AS "feeMaximum",
          is_active AS "isActive",
          created_by AS "createdBy",
          updated_by AS "updatedBy",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
      `;
      const result = await client.query(query, [id, activatedBy]);
      if (result.rows.length === 0) {
        await client.query("ROLLBACK");
        return null;
      }
      await client.query("COMMIT");

      const config = result.rows[0];
      await this.invalidateAllCaches();
      await this.logAuditEntry(id, "ACTIVATE", null, config, activatedBy, ipAddress, userAgent);
      return config;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async getAuditHistory(configId: string): Promise<unknown[]> {
    const query = `
      SELECT
        a.id, a.action,
        a.old_values AS "oldValues",
        a.new_values AS "newValues",
        a.changed_at AS "changedAt",
        a.ip_address AS "ipAddress",
        a.user_agent AS "userAgent",
        u.phone_number AS "changedByUser"
      FROM fee_configuration_audit a
      JOIN users u ON a.changed_by = u.id
      WHERE a.fee_config_id = $1
      ORDER BY a.changed_at DESC
    `;
    const result = await pool.query(query, [configId]);
    return result.rows;
  }

  private async logAuditEntry(
    configId: string,
    action: string,
    oldValues: unknown,
    newValues: unknown,
    changedBy: string,
    ipAddress?: string,
    userAgent?: string,
  ): Promise<void> {
    await pool.query(
      `INSERT INTO fee_configuration_audit
         (fee_config_id, action, old_values, new_values, changed_by, ip_address, user_agent)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        configId,
        action,
        oldValues ? JSON.stringify(oldValues) : null,
        newValues ? JSON.stringify(newValues) : null,
        changedBy,
        ipAddress,
        userAgent,
      ],
    );
  }

  private async invalidateCache(id: string): Promise<void> {
    const cacheKey = `${CACHE_KEY_PREFIX}${id}`;
    await Promise.all([
      layeredCache.del(cacheKey),
      layeredCache.del(ACTIVE_CONFIG_KEY),
    ]);
  }

  private async invalidateAllCaches(): Promise<void> {
    await Promise.all([
      layeredCache.delPattern(`${CACHE_KEY_PREFIX}*`),
      layeredCache.del(ACTIVE_CONFIG_KEY),
    ]);
  }
}

export const feeService = new FeeService();
