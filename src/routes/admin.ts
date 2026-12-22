import { createQueueControlRouter } from "./admin/queueControl";
import { providerQueueControl } from "../queue/providerQueueControl";
import { auditService } from "../services/auditService";
import logger, { getTelecomAverageMetrics } from "../utils/logger";

import { Router, Request, Response, NextFunction } from "express";
import * as StellarSdk from "@stellar/stellar-sdk";
import { generateToken } from "../auth/jwt";
import {
  updateAdminNotesHandler,
  refundTransactionHandler,
  sendTransactionKeysetPage,
  wantsKeysetPagination,
} from "../controllers/transactionController";
import {
  DashboardConfig,
  validateDashboardConfig,
  DASHBOARD_CONFIG_VALIDATION_ERRORS,
} from "../utils/dashboardConfig";
import { auditInterceptor } from "../middleware/auditInterceptor";
import {
  rateLimitExport,
  rateLimitListQueries,
  RATE_LIMIT_CONFIG,
} from "../middleware/rateLimit";
import { MobileMoneyService } from "../services/mobilemoney/mobileMoneyService";
import { getQueueStats } from "../queue/transactionQueue";
import { redisClient } from "../config/redis";
import { checkReplicaHealth, pool } from "../config/database";
import { UserModel } from "../models/users";
import { TransactionModel, TransactionStatus } from "../models/transaction";
import { StellarService } from "../services/stellar/stellarService";
import { ledgerService } from "../services/ledgerService";
import highThroughputService from "../services/stellar/highThroughputService";
import multer from "multer";
import { parseCSV, reconcileTransactions } from "../services/csvReconciliation";
import { ProviderReconciliationService } from "../services/providerReconciliationService";
import {
  getTransactionResolutionPercentiles,
  getDisputeResolutionPercentiles,
  getTransactionResolutionTrends,
  getDisputeResolutionTrends,
} from "../services/metrics";
import { getTransactionStageQuantiles } from "../monitoring/metrics";
import { dlqInspectorHandler } from "../queue/dlq";
import {
  triggerManualTransfer,
  getLiquidityTransfers,
} from "../services/liquidityTransferService";
import {
  ComplianceDocumentModel,
  ComplianceDocumentStatus,
  ComplianceDocumentCreateInput,
  ComplianceDocumentUpdateInput,
} from "../models/complianceDocument";
import { providerSettingsService } from "../services/providerSettingsService";
import { systemConfigService } from "../services/systemConfigService";
import { ProviderConfigCacheInvalidation } from "../services/cacheAside";
import { resetCircuitBreakerForProvider } from "../utils/circuitBreaker";
import { ERROR_CODES } from "../constants/errorCodes";
import { createError } from "../middleware/errorHandler";
import { AuditLogFilter, AuditLogModel } from "../models/auditLog";
import { sarReportService } from "../services/sarReportService";

import adminControllerRouter from "../controllers/adminController";
import { csrfProtection, issueCsrfToken } from "../middleware/csrfProtection";
import {
  CasbinPolicyValidationError,
  reloadCasbinPolicies,
} from "../middleware/rbac";

const router = Router();

// Double Submit Cookie CSRF check for browser (cookie-bearing) sessions on
// every state-changing admin endpoint (#2565). Must run before any handler.
router.use(csrfProtection());

/**
 * GET /api/admin/csrf-token
 * Rotate the CSRF token for the current browser session (e.g. after expiry).
 */
router.get("/csrf-token", (_req: Request, res: Response) => {
  const csrfToken = issueCsrfToken(res);
  res.json({ csrfToken });
});

router.use("/monitoring", adminControllerRouter);

/**
 * POST /api/admin/compliance/sar/:userId
 * One-click SAR export compiling customer profile, KYC links, transaction timeline, and audit logs.
 */
router.post(
  "/compliance/sar/:userId",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userId } = req.params;
      const officer = (req as any).user;
      const officerId = officer?.id || "compliance_officer_admin";
      const { justification } = req.body || {};

      const reportPackage = await sarReportService.generateSARDraft(
        userId,
        officerId,
        {
          justification,
          ipAddress: req.ip,
          userAgent: req.get("user-agent"),
        },
      );

      res.status(200).json({
        message: "SAR report package generated successfully",
        report: reportPackage,
      });
    } catch (error: any) {
      next(error);
    }
  },
);
const IMPERSONATION_TOKEN_EXPIRES_IN = "15m";
const IMPERSONATION_TOKEN_TTL_MS = 15 * 60 * 1000;
const READ_ONLY_IMPERSONATION_MESSAGE = "Read-only mode active";

router.use(auditInterceptor(pool));

// Multer configuration for CSV uploads
const csvUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB limit
  fileFilter: (_req, file, cb) => {
    if (
      file.mimetype === "text/csv" ||
      file.mimetype === "application/vnd.ms-excel" ||
      file.originalname.endsWith(".csv")
    ) {
      cb(null, true);
    } else {
      cb(new Error("Only CSV files are allowed"));
    }
  },
});

interface User {
  id: string;
  role: string;
  locked?: boolean;
  dashboard_config?: DashboardConfig;
  [key: string]: unknown;
}

interface Transaction {
  id: string;
  [key: string]: unknown;
}

interface AuthRequest extends Request {
  user?: User;
}

type BulkActionResult = {
  userId: string;
  status: "success" | "failed";
  message?: string;
};

type BulkTransactionActionResult = {
  transactionId: string;
  status: "success" | "failed";
  message?: string;
};

const normalizeBulkIds = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];

  const ids = value
    .filter((id): id is string => typeof id === "string")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);

  return Array.from(new Set(ids));
};

const MAX_BULK_IDS = 100;

/**
 * Mock services (replace with real DB/services)
 */
const users: User[] = [];
const transactionModel = new TransactionModel();
const complianceDocumentModel = new ComplianceDocumentModel();
const auditLogModel = new AuditLogModel();

const isAdminRole = (role?: string) =>
  role === "admin" || role === "super-admin";

const isSuperAdminRole = (role?: string) => role === "super-admin";

const buildAuditContext = (req: Request) => {
  const authReq = req as AuthRequest;

  return {
    actorUserId: authReq.user?.id,
    actorRole: authReq.user?.role,
    method: req.method,
    path: req.originalUrl,
    ip: req.ip,
    userAgent: req.get("user-agent"),
    timestamp: new Date().toISOString(),
  };
};

const logImpersonationAuditEvent = (
  event:
    | "IMPERSONATION_TOKEN_ISSUED"
    | "IMPERSONATION_TOKEN_DENIED"
    | "IMPERSONATION_TOKEN_REJECTED",
  req: Request,
  details: Record<string, unknown>,
) => {
  console.log("[ADMIN IMPERSONATION]", {
    event,
    ...buildAuditContext(req),
    ...details,
  });
};

/**
 * Middleware: Require Admin Role
 */
const requireAdmin = (req: Request, res: Response, next: NextFunction) => {
  // Assume req.user is set by auth middleware
  const user = (req as AuthRequest).user;

  if (!user || !isAdminRole(user.role)) {
    throw createError(ERROR_CODES.FORBIDDEN, "Admin access required", {
      message: "Admin access required",
    });
  }

  next();
};

const requireSuperAdmin = (req: Request, res: Response, next: NextFunction) => {
  const user = (req as AuthRequest).user;

  if (!user || !isSuperAdminRole(user.role)) {
    logImpersonationAuditEvent("IMPERSONATION_TOKEN_DENIED", req, {
      reason: "super_admin_required",
    });
    throw createError(ERROR_CODES.FORBIDDEN, "Super-admin access required", {
      message: "Super-admin access required",
    });
  }

  next();
};

/**
 * Middleware: Admin Logger
 */
const logAdminAction = (action: string) => {
  return (req: Request, res: Response, next: NextFunction) => {
    console.log(`[ADMIN ACTION] ${action}`, {
      adminId: (req as AuthRequest).user?.id,
      method: req.method,
      path: req.originalUrl,
      body: req.body,
      timestamp: new Date().toISOString(),
    });
    next();
  };
};

/**
 * Helper: Pagination
 */
const paginate = <T>(data: T[], page: number, limit: number) => {
  const start = (page - 1) * limit;
  const end = start + limit;

  return {
    data: data.slice(start, end),
    pagination: {
      total: data.length,
      page,
      limit,
      totalPages: Math.ceil(data.length / limit),
    },
  };
};

const parseAuditLogQuery = (req: Request) => {
  const page = Number.parseInt(String(req.query.page ?? "1"), 10);
  const limit = Number.parseInt(String(req.query.limit ?? "50"), 10);

  if (!Number.isInteger(page) || page < 1) {
    throw createError(ERROR_CODES.INVALID_INPUT, "page must be a positive integer");
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw createError(ERROR_CODES.INVALID_INPUT, "limit must be an integer between 1 and 200");
  }

  const filter: AuditLogFilter = { limit, offset: (page - 1) * limit };
  for (const key of ["adminId", "action", "resource", "resourceId"] as const) {
    const value = req.query[key];
    if (typeof value === "string" && value.trim()) {
      filter[key] = value.trim();
    }
  }

  return { page, limit, filter };
};

router.get(
  "/audit-logs",
  requireAdmin,
  logAdminAction("LIST_AUDIT_LOGS"),
  async (req: Request, res: Response) => {
    try {
      const { page, limit, filter } = parseAuditLogQuery(req);
      const [data, total] = await Promise.all([
        auditLogModel.list(filter),
        auditLogModel.count(filter),
      ]);

      res.json({
        data,
        pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
      });
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode) throw error;
      logger.error("Error listing audit logs:", error);
      throw createError(ERROR_CODES.INTERNAL_ERROR, "Failed to list audit logs");
    }
  },
);

router.get(
  "/audit-export",
  requireAdmin,
  logAdminAction("EXPORT_AUDIT_PACKAGE"),
  async (req: Request, res: Response) => {
    try {
      const fromRaw = String(req.query.from || "");
      const toRaw = String(req.query.to || "");
      const from = fromRaw ? new Date(fromRaw) : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      const to = toRaw ? new Date(toRaw) : new Date();
      if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
        throw createError(ERROR_CODES.INVALID_INPUT, "from and to must be valid ISO dates");
      }
      const { archive } = await auditService.buildAuditExportArchive({
        from,
        to,
        includeKycDocuments: String(req.query.includeKycDocuments ?? "true") !== "false",
      });
      const filename = `audit-export-${from.toISOString().slice(0, 10)}-${to.toISOString().slice(0, 10)}.zip`;
      res.setHeader("Content-Type", "application/zip");
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      archive.pipe(res);
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode) throw error;
      logger.error("Error generating audit export:", error);
      throw createError(ERROR_CODES.INTERNAL_ERROR, "Failed to generate audit export");
    }
  },
);

router.get(
  "/audit-logs/view",
  requireAdmin,
  logAdminAction("VIEW_AUDIT_LOGS"),
  (_req: Request, res: Response) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Audit Trail</title><style>
*{box-sizing:border-box}body{margin:0;padding:24px;font:14px system-ui,sans-serif;background:#f6f7f9;color:#17202a}
main{max-width:1400px;margin:auto}h1{font-size:24px;margin:0 0 18px}form{display:grid;grid-template-columns:repeat(4,1fr) auto;gap:10px;margin-bottom:18px}
input,button{font:inherit;padding:9px 10px;border:1px solid #c9d1d9;border-radius:4px;background:white}button{background:#155eef;color:white;border-color:#155eef;cursor:pointer}
.table-wrap{overflow:auto;background:white;border:1px solid #d8dee4}table{width:100%;border-collapse:collapse;min-width:900px}th,td{text-align:left;vertical-align:top;padding:10px;border-bottom:1px solid #eaeef2}th{background:#eef2f6;font-size:12px;text-transform:uppercase}td{white-space:pre-wrap}td.diff{max-width:360px;word-break:break-word;font-family:ui-monospace,monospace;font-size:12px}#status{margin:12px 0;color:#586069}.pager{display:flex;justify-content:space-between;align-items:center;margin-top:12px}
@media(max-width:800px){body{padding:14px}form{grid-template-columns:1fr 1fr}.table-wrap{margin:0 -14px;border-left:0;border-right:0}}
</style></head><body><main><h1>Audit Trail</h1>
<form id="filters"><input name="adminId" placeholder="Admin ID"><input name="action" placeholder="Action"><input name="resource" placeholder="Resource"><input name="resourceId" placeholder="Resource ID"><button type="submit">Filter</button></form>
<div id="status">Loading...</div><div class="table-wrap"><table><thead><tr><th>Time</th><th>Admin</th><th>Action</th><th>Resource</th><th>Resource ID</th><th>IP address</th><th>User agent</th><th>Change</th></tr></thead><tbody id="rows"></tbody></table></div>
<div class="pager"><button id="previous" type="button">Previous</button><span id="page"></span><button id="next" type="button">Next</button></div></main>
<script>
const form=document.getElementById('filters'), rows=document.getElementById('rows'), status=document.getElementById('status'), pageLabel=document.getElementById('page');
let page=1, totalPages=1;
function cell(row,value, className){const el=document.createElement(row);el.textContent=value ?? '';if(className)el.className=className;return el;}
async function load(){const params=new URLSearchParams(new FormData(form));params.set('page',page);params.set('limit','50');status.textContent='Loading...';
try{const response=await fetch('/api/admin/audit-logs?'+params,{credentials:'include'});if(response.status===401||response.status===403){status.innerHTML='Session expired. Please <a href="/api/auth/login" style="color:#155eef;">log in</a> again.';rows.replaceChildren();return;}if(!response.ok)throw new Error('HTTP '+response.status);const result=await response.json();rows.replaceChildren();
result.data.forEach(log=>{const tr=document.createElement('tr');[new Date(log.createdAt).toLocaleString(),log.adminId,log.action,log.resource,log.resourceId,log.ipAddress,log.userAgent].forEach(value=>tr.appendChild(cell('td',value)));tr.appendChild(cell('td',JSON.stringify(log.diff,null,2),'diff'));rows.appendChild(tr)});
totalPages=result.pagination.totalPages;pageLabel.textContent='Page '+result.pagination.page+' of '+Math.max(totalPages,1)+' ('+result.pagination.total+' entries)';status.textContent=result.data.length?'':'No audit entries found';document.getElementById('previous').disabled=page<=1;document.getElementById('next').disabled=page>=totalPages;
}catch(error){status.textContent='Unable to load audit trail';rows.replaceChildren()}}
form.addEventListener('submit',event=>{event.preventDefault();page=1;load()});document.getElementById('previous').onclick=()=>{if(page>1){page--;load()}};document.getElementById('next').onclick=()=>{if(page<totalPages){page++;load()}};load();
</script></body></html>`);
  },
);

/**
 * =========================
 * DYNAMIC SYSTEM CONFIGURATION
 * =========================
 */

router.get(
  "/config",
  requireAdmin,
  logAdminAction("LIST_SYSTEM_CONFIG"),
  async (req: Request, res: Response) => {
    try {
      const category = req.query.category as string | undefined;
      const configs = await systemConfigService.getAll(category);

      res.json({
        success: true,
        configs,
        total: configs.length,
      });
    } catch (err) {
      logger.error("Error listing system config:", err);
      throw createError(ERROR_CODES.INTERNAL_ERROR, "Failed to list system configuration");
    }
  },
);

router.get(
  "/config/:key",
  requireAdmin,
  logAdminAction("GET_SYSTEM_CONFIG"),
  async (req: Request, res: Response) => {
    try {
      const entry = await systemConfigService.get(req.params.key);

      if (!entry) {
        throw createError(ERROR_CODES.NOT_FOUND, `Config key '${req.params.key}' not found`);
      }

      res.json({ success: true, config: entry });
    } catch (err) {
      if ((err as any).statusCode) throw err;
      logger.error("Error fetching system config:", err);
      throw createError(ERROR_CODES.INTERNAL_ERROR, "Failed to fetch system configuration");
    }
  },
);

router.put(
  "/config",
  requireAdmin,
  logAdminAction("UPSERT_SYSTEM_CONFIG"),
  async (req: Request, res: Response) => {
    try {
      const adminUser = (req as AuthRequest).user;
      if (!adminUser) {
        throw createError(ERROR_CODES.UNAUTHORIZED, "Authentication required");
      }

      const { key, value, category, description, value_type } = req.body;

      if (!key || typeof key !== "string" || key.trim().length === 0) {
        throw createError(ERROR_CODES.INVALID_INPUT, "key is required and must be a non-empty string");
      }
      if (value === undefined || value === null) {
        throw createError(ERROR_CODES.INVALID_INPUT, "value is required");
      }

      const validTypes = ["string", "number", "boolean", "json"];
      if (value_type && !validTypes.includes(value_type)) {
        throw createError(
          ERROR_CODES.INVALID_INPUT,
          `value_type must be one of: ${validTypes.join(", ")}`,
        );
      }

      const entry = await systemConfigService.upsert({
        key: key.trim(),
        value: String(value),
        category,
        description,
        value_type,
        updated_by: adminUser.id,
      });

      res.json({
        success: true,
        message: `Config '${key}' updated`,
        config: entry,
      });
    } catch (err) {
      if ((err as any).statusCode) throw err;
      logger.error("Error upserting system config:", err);
      throw createError(ERROR_CODES.INTERNAL_ERROR, "Failed to update system configuration");
    }
  },
);

router.delete(
  "/config/:key",
  requireAdmin,
  logAdminAction("DELETE_SYSTEM_CONFIG"),
  async (req: Request, res: Response) => {
    try {
      const adminUser = (req as AuthRequest).user;
      if (!adminUser) {
        throw createError(ERROR_CODES.UNAUTHORIZED, "Authentication required");
      }

      const deleted = await systemConfigService.delete(req.params.key);

      if (!deleted) {
        throw createError(ERROR_CODES.NOT_FOUND, `Config key '${req.params.key}' not found`);
      }

      res.json({
        success: true,
        message: `Config '${req.params.key}' deleted`,
      });
    } catch (err) {
      if ((err as any).statusCode) throw err;
      logger.error("Error deleting system config:", err);
      throw createError(ERROR_CODES.INTERNAL_ERROR, "Failed to delete system configuration");
    }
  },
);

router.patch(
  "/config/bulk",
  requireAdmin,
  logAdminAction("BULK_UPDATE_SYSTEM_CONFIG"),
  async (req: Request, res: Response) => {
    try {
      const adminUser = (req as AuthRequest).user;
      if (!adminUser) {
        throw createError(ERROR_CODES.UNAUTHORIZED, "Authentication required");
      }

      const { configs } = req.body;

      if (!Array.isArray(configs) || configs.length === 0) {
        throw createError(
          ERROR_CODES.INVALID_INPUT,
          "configs must be a non-empty array of { key, value } objects",
        );
      }

      if (configs.length > 50) {
        throw createError(ERROR_CODES.LIMIT_EXCEEDED, "Maximum 50 configs per bulk update");
      }

      for (const c of configs) {
        if (!c.key || typeof c.key !== "string") {
          throw createError(ERROR_CODES.INVALID_INPUT, "Each config must have a string 'key'");
        }
        if (c.value === undefined || c.value === null) {
          throw createError(ERROR_CODES.INVALID_INPUT, `Config '${c.key}' must have a 'value'`);
        }
      }

      const results = await systemConfigService.bulkUpsert(
        configs.map((c: any) => ({
          key: c.key.trim(),
          value: String(c.value),
          category: c.category,
          description: c.description,
          value_type: c.value_type,
          updated_by: adminUser.id,
        })),
      );

      res.json({
        success: true,
        message: `Bulk upserted ${results.length} configs`,
        configs: results,
      });
    } catch (err) {
      if ((err as any).statusCode) throw err;
      logger.error("Error bulk upserting system config:", err);
      throw createError(ERROR_CODES.INTERNAL_ERROR, "Failed to bulk update system configuration");
    }
  },
);

/**
 * =========================
 * METRICS
 * =========================
 */

// GET /api/admin/metrics/transactions/resolution
router.get(
  "/metrics/transactions/resolution",
  requireAdmin,
  logAdminAction("GET_TRANSACTION_RESOLUTION_METRICS"),
  async (req: Request, res: Response) => {
    try {
      const daysBack = parseInt(req.query.days as string) || 30;
      const metrics = await getTransactionResolutionPercentiles(daysBack);
      const trends = await getTransactionResolutionTrends(7);

      res.json({
        metrics,
        trends,
        period: `${daysBack} days`,
        sla_threshold_ms: 24 * 60 * 60 * 1000,
        sla_threshold_hours: 24,
      });
    } catch (err) {
      logger.error("Error fetching transaction resolution metrics:", err);
      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        "Failed to retrieve transaction resolution metrics",
        {
          message: err instanceof Error ? err.message : "Unknown error",
        },
      );
    }
  },
);

// GET /api/admin/metrics/telecom-latency
router.get(
  "/metrics/telecom-latency",
  requireAdmin,
  logAdminAction("GET_TELECOM_LATENCY_METRICS"),
  async (req: Request, res: Response) => {
    try {
      const provider = req.query.provider as string | undefined;
      const metrics = getTelecomAverageMetrics(provider);
      res.json({
        success: true,
        timestamp: new Date().toISOString(),
        data: metrics,
      });
    } catch (err) {
      logger.error("Error fetching telecom latency metrics:", err);
      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        "Failed to retrieve telecom latency metrics",
        {
          message: err instanceof Error ? err.message : "Unknown error",
        },
      );
    }
  },
);


// POST /api/admin/users/bulk/freeze
router.post(
  "/users/bulk/freeze",
  requireAdmin,
  logAdminAction("BULK_FREEZE_USERS"),
  async (req: Request, res: Response) => {
    try {
      const adminUser = (req as AuthRequest).user;
      if (!adminUser) {
        throw createError(ERROR_CODES.UNAUTHORIZED, "Authentication required", {
          message: "Authentication required",
        });
      }

      const { reason } = req.body;
      if (!reason || typeof reason !== "string" || reason.trim().length === 0) {
        throw createError(
          ERROR_CODES.INVALID_INPUT,
          "A reason is required for freezing an account",
          {
            message: "A reason is required for freezing an account",
          },
        );
      }

      const userIds = normalizeBulkIds(req.body?.userIds);
      if (userIds.length === 0) {
        throw createError(
          ERROR_CODES.INVALID_INPUT,
          "userIds must be a non-empty array of user IDs",
          {
            message: "userIds must be a non-empty array of user IDs",
          },
        );
      }

      if (userIds.length > MAX_BULK_IDS) {
        throw createError(
          ERROR_CODES.LIMIT_EXCEEDED,
          `Too many userIds supplied (max ${MAX_BULK_IDS})`,
          {
            message: `Too many userIds supplied (max ${MAX_BULK_IDS})`,
          },
        );
      }

      const userModel = new UserModel();
      const results: BulkActionResult[] = [];

      for (const userId of userIds) {
        try {
          const user = await userModel.findById(userId);
          if (!user) {
            results.push({
              userId,
              status: "failed",
              message: "User not found",
            });
            continue;
          }

          if (user.status === "frozen") {
            results.push({
              userId,
              status: "failed",
              message: "User account is already frozen",
            });
            continue;
          }

          const updatedUser = await userModel.updateStatus(
            userId,
            "frozen",
            adminUser.id,
            reason.trim(),
            req.ip,
            req.get("user-agent"),
          );

          if (!updatedUser) {
            results.push({
              userId,
              status: "failed",
              message: "Failed to freeze user account",
            });
            continue;
          }

          results.push({ userId, status: "success" });
        } catch (error) {
          results.push({
            userId,
            status: "failed",
            message: error instanceof Error ? error.message : "Unknown error",
          });
        }
      }

      const succeeded = results.filter((r) => r.status === "success").length;
      const failed = results.length - succeeded;

      return res.json({
        message: "Bulk freeze completed",
        summary: {
          total: results.length,
          succeeded,
          failed,
        },
        results,
      });
    } catch (error) {
      logger.error("Error bulk freezing users:", error);
      throw createError(ERROR_CODES.INTERNAL_ERROR, "Internal server error");
    }
  },
);

// POST /api/admin/users/bulk/unfreeze
router.post(
  "/users/bulk/unfreeze",
  requireAdmin,
  logAdminAction("BULK_UNFREEZE_USERS"),
  async (req: Request, res: Response) => {
    try {
      const adminUser = (req as AuthRequest).user;
      if (!adminUser) {
        throw createError(ERROR_CODES.UNAUTHORIZED, "Authentication required", {
          message: "Authentication required",
        });
      }

      const { reason } = req.body;
      if (!reason || typeof reason !== "string" || reason.trim().length === 0) {
        throw createError(
          ERROR_CODES.INVALID_INPUT,
          "A reason is required for unfreezing an account",
          {
            message: "A reason is required for unfreezing an account",
          },
        );
      }

      const userIds = normalizeBulkIds(req.body?.userIds);
      if (userIds.length === 0) {
        throw createError(
          ERROR_CODES.INVALID_INPUT,
          "userIds must be a non-empty array of user IDs",
          {
            message: "userIds must be a non-empty array of user IDs",
          },
        );
      }

      if (userIds.length > MAX_BULK_IDS) {
        throw createError(
          ERROR_CODES.LIMIT_EXCEEDED,
          `Too many userIds supplied (max ${MAX_BULK_IDS})`,
          {
            message: `Too many userIds supplied (max ${MAX_BULK_IDS})`,
          },
        );
      }

      const userModel = new UserModel();
      const results: BulkActionResult[] = [];

      for (const userId of userIds) {
        try {
          const user = await userModel.findById(userId);
          if (!user) {
            results.push({
              userId,
              status: "failed",
              message: "User not found",
            });
            continue;
          }

          if (user.status !== "frozen") {
            results.push({
              userId,
              status: "failed",
              message: "User account is not frozen",
            });
            continue;
          }

          const updatedUser = await userModel.updateStatus(
            userId,
            "active",
            adminUser.id,
            reason.trim(),
            req.ip,
            req.get("user-agent"),
          );

          if (!updatedUser) {
            results.push({
              userId,
              status: "failed",
              message: "Failed to unfreeze user account",
            });
            continue;
          }

          results.push({ userId, status: "success" });
        } catch (error) {
          results.push({
            userId,
            status: "failed",
            message: error instanceof Error ? error.message : "Unknown error",
          });
        }
      }

      const succeeded = results.filter((r) => r.status === "success").length;
      const failed = results.length - succeeded;

      return res.json({
        message: "Bulk unfreeze completed",
        summary: {
          total: results.length,
          succeeded,
          failed,
        },
        results,
      });
    } catch (error) {
      logger.error("Error bulk unfreezing users:", error);
      throw createError(ERROR_CODES.INTERNAL_ERROR, "Internal server error");
    }
  },
);

// GET /api/admin/metrics/disputes/resolution
router.get(
  "/metrics/disputes/resolution",
  requireAdmin,
  logAdminAction("GET_DISPUTE_RESOLUTION_METRICS"),
  async (req: Request, res: Response) => {
    try {
      const daysBack = parseInt(req.query.days as string) || 30;
      const metrics = await getDisputeResolutionPercentiles(daysBack);
      const trends = await getDisputeResolutionTrends(7);

      res.json({
        metrics,
        trends,
        period: `${daysBack} days`,
        sla_threshold_ms: 24 * 60 * 60 * 1000,
        sla_threshold_hours: 24,
      });
    } catch (err) {
      logger.error("Error fetching dispute resolution metrics:", err);
      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        "Failed to retrieve dispute resolution metrics",
        {
          message: err instanceof Error ? err.message : "Unknown error",
        },
      );
    }
  },
);

/**
 * =========================
 * USERS
 * =========================
 */

// GET /api/admin/users
router.get(
  "/users",
  requireAdmin,
  rateLimitListQueries,
  logAdminAction("LIST_USERS"),
  (req: Request, res: Response) => {
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 10;

    const result = paginate(users, page, limit);

    res.json(result);
  },
);
// GET /api/admin/users/:id
router.get(
  "/users/:id",
  requireAdmin,
  logAdminAction("GET_USER"),
  (req: Request, res: Response) => {
    const user = users.find((u) => u.id === req.params.id);

    if (!user) {
      throw createError(ERROR_CODES.NOT_FOUND, "User not found", {
        message: "User not found",
      });
    }

    res.json(user);
  },
);
// POST /api/admin/users/:id/impersonation-token
router.post(
  "/users/:id/impersonation-token",
  requireAdmin,
  requireSuperAdmin,
  (req: Request, res: Response) => {
    const actor = (req as AuthRequest).user;
    const targetUser = users.find((u) => u.id === req.params.id);
    const reason =
      typeof req.body?.reason === "string" ? req.body.reason.trim() : "";

    if (!targetUser) {
      logImpersonationAuditEvent("IMPERSONATION_TOKEN_REJECTED", req, {
        targetUserId: req.params.id,
        reason: "target_user_not_found",
      });
      throw createError(ERROR_CODES.NOT_FOUND, "User not found", {
        message: "User not found",
      });
    }

    if (!actor) {
      logImpersonationAuditEvent("IMPERSONATION_TOKEN_REJECTED", req, {
        targetUserId: targetUser.id,
        reason: "missing_actor_context",
      });
      throw createError(ERROR_CODES.UNAUTHORIZED, "Authentication required", {
        message: "Authentication required",
      });
    }

    if (actor.id === targetUser.id) {
      logImpersonationAuditEvent("IMPERSONATION_TOKEN_REJECTED", req, {
        targetUserId: targetUser.id,
        reason: "self_impersonation_blocked",
      });
      throw createError(
        ERROR_CODES.INVALID_INPUT,
        "Cannot generate an impersonation token for yourself",
        {
          message: "Cannot generate an impersonation token for yourself",
        },
      );
    }

    if (!reason) {
      logImpersonationAuditEvent("IMPERSONATION_TOKEN_REJECTED", req, {
        targetUserId: targetUser.id,
        reason: "missing_support_reason",
      });
      throw createError(
        ERROR_CODES.INVALID_INPUT,
        "A support reason is required for impersonation",
        {
          message: "A support reason is required for impersonation",
        },
      );
    }

    const email =
      typeof targetUser.email === "string" && targetUser.email.trim()
        ? targetUser.email
        : `${targetUser.id}@impersonated.local`;
    const expiresAt = new Date(
      Date.now() + IMPERSONATION_TOKEN_TTL_MS,
    ).toISOString();
    const token = generateToken(
      {
        userId: targetUser.id,
        email,
        impersonation: {
          active: true,
          readOnly: true,
          actorUserId: actor.id,
          actorRole: actor.role,
          targetUserId: targetUser.id,
          reason,
          issuedAt: new Date().toISOString(),
        },
      },
      { expiresIn: IMPERSONATION_TOKEN_EXPIRES_IN },
    );

    logImpersonationAuditEvent("IMPERSONATION_TOKEN_ISSUED", req, {
      targetUserId: targetUser.id,
      supportReason: reason,
      expiresAt,
    });

    return res.status(201).json({
      message: "Read-only impersonation token generated",
      token,
      expiresAt,
      impersonation: {
        actorUserId: actor.id,
        actorRole: actor.role,
        targetUserId: targetUser.id,
        readOnly: true,
        reason,
      },
      guidance: READ_ONLY_IMPERSONATION_MESSAGE,
    });
  },
);

// POST /api/admin/users/bulk/unlock
router.post(
  "/users/bulk/unlock",
  requireAdmin,
  logAdminAction("BULK_UNLOCK_USERS"),
  async (req: Request, res: Response) => {
    try {
      const adminUser = (req as AuthRequest).user;
      if (!adminUser) {
        throw createError(ERROR_CODES.UNAUTHORIZED, "Authentication required", {
          message: "Authentication required",
        });
      }

      const userIds = normalizeBulkIds(req.body?.userIds);
      if (userIds.length === 0) {
        throw createError(
          ERROR_CODES.INVALID_INPUT,
          "userIds must be a non-empty array of user IDs",
          {
            message: "userIds must be a non-empty array of user IDs",
          },
        );
      }

      if (userIds.length > MAX_BULK_IDS) {
        throw createError(
          ERROR_CODES.LIMIT_EXCEEDED,
          `Too many userIds supplied (max ${MAX_BULK_IDS})`,
          {
            message: `Too many userIds supplied (max ${MAX_BULK_IDS})`,
          },
        );
      }

      const results: BulkActionResult[] = [];

      for (const userId of userIds) {
        try {
          const user = users.find((u) => u.id === userId);
          if (!user) {
            results.push({
              userId,
              status: "failed",
              message: "User not found",
            });
            continue;
          }

          user.locked = false;
          results.push({ userId, status: "success" });
        } catch (error) {
          results.push({
            userId,
            status: "failed",
            message: error instanceof Error ? error.message : "Unknown error",
          });
        }
      }

      const succeeded = results.filter((r) => r.status === "success").length;
      const failed = results.length - succeeded;

      return res.json({
        message: "Bulk unlock completed",
        summary: {
          total: results.length,
          succeeded,
          failed,
        },
        results,
      });
    } catch (error) {
      logger.error("Error bulk unlocking users:", error);
      throw createError(ERROR_CODES.INTERNAL_ERROR, "Internal server error");
    }
  },
);

// PUT /api/admin/users/:id
router.put(
  "/users/:id",
  requireAdmin,
  logAdminAction("UPDATE_USER"),
  (req: Request, res: Response) => {
    const user = users.find((u) => u.id === req.params.id);

    if (!user) {
      throw createError(ERROR_CODES.NOT_FOUND, "User not found", {
        message: "User not found",
      });
    }

    Object.assign(user, req.body);

    res.json({ message: "User updated", user });
  },
);

// POST /api/admin/users/:id/unlock
router.post(
  "/users/:id/unlock",
  requireAdmin,
  logAdminAction("UNLOCK_USER"),
  (req: Request, res: Response) => {
    const user = users.find((u) => u.id === req.params.id);

    if (!user) {
      throw createError(ERROR_CODES.NOT_FOUND, "User not found", {
        message: "User not found",
      });
    }

    user.locked = false;

    res.json({ message: "User account unlocked" });
  },
);

// POST /api/admin/users/:id/freeze
router.post(
  "/users/:id/freeze",
  requireAdmin,
  logAdminAction("FREEZE_USER"),
  async (req: Request, res: Response) => {
    try {
      const userId = req.params.id;
      const { reason } = req.body;
      const adminUser = (req as AuthRequest).user;

      if (!adminUser) {
        throw createError(ERROR_CODES.UNAUTHORIZED, "Authentication required", {
          message: "Authentication required",
        });
      }

      // Validate reason
      if (!reason || typeof reason !== "string" || reason.trim().length === 0) {
        throw createError(
          ERROR_CODES.INVALID_INPUT,
          "A reason is required for freezing an account",
          {
            message: "A reason is required for freezing an account",
          },
        );
      }

      const userModel = new UserModel();

      // Check if user exists
      const user = await userModel.findById(userId);
      if (!user) {
        throw createError(ERROR_CODES.NOT_FOUND, "User not found", {
          message: "User not found",
        });
      }

      // Check if already frozen
      if (user.status === "frozen") {
        throw createError(
          ERROR_CODES.CONFLICT,
          "User account is already frozen",
          {
            message: "User account is already frozen",
          },
        );
      }

      // Freeze the user
      const updatedUser = await userModel.updateStatus(
        userId,
        "frozen",
        adminUser.id,
        reason.trim(),
        req.ip,
        req.get("user-agent"),
      );

      if (!updatedUser) {
        throw createError(
          ERROR_CODES.INTERNAL_ERROR,
          "Failed to freeze user account",
          {
            message: "Failed to freeze user account",
          },
        );
      }

      console.log(`[ADMIN] User account frozen: ${userId}`, {
        adminId: adminUser.id,
        targetUserId: userId,
        reason: reason.trim(),
        timestamp: new Date().toISOString(),
      });

      res.json({
        message: "User account frozen successfully",
        user: {
          id: updatedUser.id,
          status: updatedUser.status,
        },
      });
    } catch (error) {
      logger.error("Error freezing user account:", error);
      throw createError(ERROR_CODES.INTERNAL_ERROR, "Internal server error");
    }
  },
);

// POST /api/admin/users/:id/unfreeze
router.post(
  "/users/:id/unfreeze",
  requireAdmin,
  logAdminAction("UNFREEZE_USER"),
  async (req: Request, res: Response) => {
    try {
      const userId = req.params.id;
      const { reason } = req.body;
      const adminUser = (req as AuthRequest).user;

      if (!adminUser) {
        throw createError(ERROR_CODES.UNAUTHORIZED, "Authentication required", {
          message: "Authentication required",
        });
      }

      // Validate reason
      if (!reason || typeof reason !== "string" || reason.trim().length === 0) {
        throw createError(
          ERROR_CODES.INVALID_INPUT,
          "A reason is required for unfreezing an account",
          {
            message: "A reason is required for unfreezing an account",
          },
        );
      }

      const userModel = new UserModel();

      // Check if user exists
      const user = await userModel.findById(userId);
      if (!user) {
        throw createError(ERROR_CODES.NOT_FOUND, "User not found", {
          message: "User not found",
        });
      }

      // Check if not frozen
      if (user.status !== "frozen") {
        throw createError(ERROR_CODES.CONFLICT, "User account is not frozen", {
          message: "User account is not frozen",
        });
      }

      // Unfreeze the user
      const updatedUser = await userModel.updateStatus(
        userId,
        "active",
        adminUser.id,
        reason.trim(),
        req.ip,
        req.get("user-agent"),
      );

      if (!updatedUser) {
        throw createError(
          ERROR_CODES.INTERNAL_ERROR,
          "Failed to unfreeze user account",
          {
            message: "Failed to unfreeze user account",
          },
        );
      }

      console.log(`[ADMIN] User account unfrozen: ${userId}`, {
        adminId: adminUser.id,
        targetUserId: userId,
        reason: reason.trim(),
        timestamp: new Date().toISOString(),
      });

      res.json({
        message: "User account unfrozen successfully",
        user: {
          id: updatedUser.id,
          status: updatedUser.status,
        },
      });
    } catch (error) {
      logger.error("Error unfreezing user account:", error);
      throw createError(ERROR_CODES.INTERNAL_ERROR, "Internal server error");
    }
  },
);

// GET /api/admin/users/:id/status-history
router.get(
  "/users/:id/status-history",
  requireAdmin,
  logAdminAction("GET_USER_STATUS_HISTORY"),
  async (req: Request, res: Response) => {
    try {
      const userId = req.params.id;
      const userModel = new UserModel();

      // Check if user exists
      const user = await userModel.findById(userId);
      if (!user) {
        throw createError(ERROR_CODES.NOT_FOUND, "User not found", {
          message: "User not found",
        });
      }

      const auditHistory = await userModel.getAuditHistory(userId);

      res.json({
        userId: user.id,
        currentStatus: user.status,
        history: auditHistory,
      });
    } catch (error) {
      logger.error("Error fetching user status history:", error);
      throw createError(ERROR_CODES.INTERNAL_ERROR, "Internal server error");
    }
  },
);

/**
 * =========================
 * DASHBOARD CONFIGURATION
 * =========================
 */

// GET /api/admin/users/:id/dashboard-config
router.get(
  "/users/:id/dashboard-config",
  requireAdmin,
  logAdminAction("GET_DASHBOARD_CONFIG"),
  (req: Request, res: Response) => {
    const user = users.find((u) => u.id === req.params.id);

    if (!user) {
      throw createError(ERROR_CODES.NOT_FOUND, "User not found", {
        message: "User not found",
      });
    }

    const config = user.dashboard_config || {
      layout: "grid",
      widgets: [],
    };

    res.json({
      userId: user.id,
      config,
    });
  },
);

// PUT /api/admin/users/:id/dashboard-config
router.put(
  "/users/:id/dashboard-config",
  requireAdmin,
  logAdminAction("UPDATE_DASHBOARD_CONFIG"),
  (req: Request, res: Response) => {
    const user = users.find((u) => u.id === req.params.id);

    if (!user) {
      throw createError(ERROR_CODES.NOT_FOUND, "User not found", {
        message: "User not found",
      });
    }

    const { config } = req.body;

    // Validate the dashboard config against the JSON schema
    if (!validateDashboardConfig(config)) {
      throw createError(
        ERROR_CODES.INVALID_INPUT,
        "Invalid dashboard configuration",
        {
          message: "Invalid dashboard configuration",
          errors: DASHBOARD_CONFIG_VALIDATION_ERRORS,
        },
      );
    }

    // Save the configuration
    user.dashboard_config = config;

    res.json({
      message: "Dashboard configuration saved",
      userId: user.id,
      config: user.dashboard_config,
    });
  },
);

// provider balance route
router.get("/providers/balances", requireAdmin, async (req, res) => {
  const mobileMoneyService = new MobileMoneyService();
  const balances = await mobileMoneyService.getAllProviderBalances();

  return res.json({
    success: true,
    data: balances,
  });
});

/**
 * =========================
 * TRANSACTIONS
 * =========================
 */

// GET /api/admin/transactions
router.get(
  "/transactions",
  requireAdmin,
  logAdminAction("LIST_TRANSACTIONS"),
  async (req: Request, res: Response) => {
    try {
      const page = Number(req.query.page) || 1;
      const limit = Number(req.query.limit) || 10;
      const reference = req.query.reference as string | undefined;

      // Keyset pagination (#2663): constant-time deep paging for admin search.
      if (wantsKeysetPagination(req.query as Record<string, unknown>)) {
        return await sendTransactionKeysetPage(
          req,
          res,
          { limit, filters: reference ? { referenceNumber: reference } : {} },
          transactionModel,
        );
      }

      const offset = (page - 1) * limit;

      const filters: any = {};
      if (reference) {
        filters.referenceNumber = reference;
      }

      const transactions = await transactionModel.list(
        limit,
        offset,
        undefined,
        undefined,
        filters,
      );
      const total = await transactionModel.count(undefined, undefined, filters);

      res.json({
        data: transactions,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        },
      });
    } catch (err) {
      logger.error("Error listing transactions for admin:", err);
      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        "Failed to list transactions",
        {
          error: "Failed to list transactions",
        },
      );
    }
  },
);

// PUT /api/admin/transactions/:id
router.put(
  "/transactions/:id",
  requireAdmin,
  rateLimitListQueries,
  logAdminAction("UPDATE_TRANSACTION"),
  async (req: Request, res: Response) => {
    try {
      const tx = await transactionModel.findById(req.params.id);

      if (!tx) {
        throw createError(ERROR_CODES.NOT_FOUND, "Transaction not found", {
          message: "Transaction not found",
        });
      }

      // Basic update logic - in a real app this would be more specific
      if (req.body.admin_notes) {
        await transactionModel.updateAdminNotes(
          req.params.id,
          req.body.admin_notes,
        );
      }

      if (req.body.status) {
        await transactionModel.updateStatus(req.params.id, req.body.status);
      }

      const updatedTx = await transactionModel.findById(req.params.id);
      res.json({ message: "Transaction updated", transaction: updatedTx });
    } catch (err) {
      logger.error("Error updating transaction:", err);
      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        "Failed to update transaction",
      );
    }
  },
);

// PATCH /api/admin/transactions/:id/notes
router.patch(
  "/transactions/:id/notes",
  requireAdmin,
  logAdminAction("UPDATE_TRANSACTION_ADMIN_NOTES"),
  updateAdminNotesHandler,
);

// POST /api/admin/transactions/:id/refund
router.post(
  "/transactions/:id/refund",
  requireAdmin,
  logAdminAction("REFUND_TRANSACTION"),
  refundTransactionHandler,
);

// PATCH /api/admin/transactions/bulk/notes
router.patch(
  "/transactions/bulk/notes",
  requireAdmin,
  logAdminAction("BULK_UPDATE_TRANSACTION_ADMIN_NOTES"),
  async (req: Request, res: Response) => {
    try {
      const adminUser = (req as AuthRequest).user;
      if (!adminUser) {
        throw createError(ERROR_CODES.UNAUTHORIZED, "Authentication required", {
          message: "Authentication required",
        });
      }

      const { admin_notes: adminNotes } = req.body;
      if (typeof adminNotes !== "string") {
        throw createError(
          ERROR_CODES.INVALID_INPUT,
          "admin_notes must be a string",
          {
            message: "admin_notes must be a string",
          },
        );
      }

      const transactionIds = normalizeBulkIds(req.body?.transactionIds);
      if (transactionIds.length === 0) {
        throw createError(
          ERROR_CODES.INVALID_INPUT,
          "transactionIds must be a non-empty array of transaction IDs",
          {
            message:
              "transactionIds must be a non-empty array of transaction IDs",
          },
        );
      }

      if (transactionIds.length > MAX_BULK_IDS) {
        throw createError(
          ERROR_CODES.LIMIT_EXCEEDED,
          `Too many transactionIds supplied (max ${MAX_BULK_IDS})`,
          {
            message: `Too many transactionIds supplied (max ${MAX_BULK_IDS})`,
          },
        );
      }

      const results: BulkTransactionActionResult[] = [];

      for (const transactionId of transactionIds) {
        try {
          const tx = await transactionModel.findById(transactionId);
          if (!tx) {
            results.push({
              transactionId,
              status: "failed",
              message: "Transaction not found",
            });
            continue;
          }

          await transactionModel.updateAdminNotes(transactionId, adminNotes);
          results.push({ transactionId, status: "success" });
        } catch (error) {
          results.push({
            transactionId,
            status: "failed",
            message: error instanceof Error ? error.message : "Unknown error",
          });
        }
      }

      const succeeded = results.filter((r) => r.status === "success").length;
      const failed = results.length - succeeded;

      return res.json({
        message: "Bulk admin notes update completed",
        summary: { total: results.length, succeeded, failed },
        results,
      });
    } catch (error) {
      logger.error("Error bulk updating transaction admin notes:", error);
      throw createError(ERROR_CODES.INTERNAL_ERROR, "Internal server error");
    }
  },
);

// PATCH /api/admin/transactions/bulk/status
router.patch(
  "/transactions/bulk/status",
  requireAdmin,
  logAdminAction("BULK_UPDATE_TRANSACTION_STATUS"),
  async (req: Request, res: Response) => {
    try {
      const adminUser = (req as AuthRequest).user;
      if (!adminUser) {
        throw createError(ERROR_CODES.UNAUTHORIZED, "Authentication required", {
          message: "Authentication required",
        });
      }

      const { status } = req.body;
      const allowed = Object.values(TransactionStatus) as string[];
      if (typeof status !== "string" || !allowed.includes(status)) {
        throw createError(
          ERROR_CODES.INVALID_INPUT,
          `status must be one of: ${allowed.join(", ")}`,
          {
            message: `status must be one of: ${allowed.join(", ")}`,
          },
        );
      }

      const transactionIds = normalizeBulkIds(req.body?.transactionIds);
      if (transactionIds.length === 0) {
        throw createError(
          ERROR_CODES.INVALID_INPUT,
          "transactionIds must be a non-empty array of transaction IDs",
          {
            message:
              "transactionIds must be a non-empty array of transaction IDs",
          },
        );
      }

      if (transactionIds.length > MAX_BULK_IDS) {
        throw createError(
          ERROR_CODES.LIMIT_EXCEEDED,
          `Too many transactionIds supplied (max ${MAX_BULK_IDS})`,
          {
            message: `Too many transactionIds supplied (max ${MAX_BULK_IDS})`,
          },
        );
      }

      const results: BulkTransactionActionResult[] = [];

      for (const transactionId of transactionIds) {
        try {
          const tx = await transactionModel.findById(transactionId);
          if (!tx) {
            results.push({
              transactionId,
              status: "failed",
              message: "Transaction not found",
            });
            continue;
          }

          await transactionModel.updateStatus(
            transactionId,
            status as TransactionStatus,
          );
          results.push({ transactionId, status: "success" });
        } catch (error) {
          results.push({
            transactionId,
            status: "failed",
            message: error instanceof Error ? error.message : "Unknown error",
          });
        }
      }

      const succeeded = results.filter((r) => r.status === "success").length;
      const failed = results.length - succeeded;

      return res.json({
        message: "Bulk status update completed",
        summary: { total: results.length, succeeded, failed },
        results,
      });
    } catch (error) {
      logger.error("Error bulk updating transaction status:", error);
      throw createError(ERROR_CODES.INTERNAL_ERROR, "Internal server error");
    }
  },
);
// POST /api/admin/transactions/bulk/refund
router.post(
  "/transactions/bulk/refund",
  requireAdmin,
  logAdminAction("BULK_REFUND_TRANSACTIONS"),
  async (req: Request, res: Response) => {
    try {
      const adminUser = (req as AuthRequest).user;
      if (!adminUser) {
        throw createError(ERROR_CODES.UNAUTHORIZED, "Authentication required", {
          message: "Authentication required",
        });
      }

      const transactionIds = normalizeBulkIds(req.body?.transactionIds);
      if (transactionIds.length === 0) {
        throw createError(
          ERROR_CODES.INVALID_INPUT,
          "transactionIds must be a non-empty array of transaction IDs",
          {
            message:
              "transactionIds must be a non-empty array of transaction IDs",
          },
        );
      }

      if (transactionIds.length > MAX_BULK_IDS) {
        throw createError(
          ERROR_CODES.LIMIT_EXCEEDED,
          `Too many transactionIds supplied (max ${MAX_BULK_IDS})`,
          {
            message: `Too many transactionIds supplied (max ${MAX_BULK_IDS})`,
          },
        );
      }

      const { calculateFee } = await import("../utils/fees.js");
      const results: BulkTransactionActionResult[] = [];

      for (const transactionId of transactionIds) {
        try {
          const transaction = await transactionModel.findById(transactionId);
          if (!transaction) {
            results.push({
              transactionId,
              status: "failed",
              message: "Transaction not found",
            });
            continue;
          }

          if (transaction.type !== "withdraw") {
            results.push({
              transactionId,
              status: "failed",
              message: "Only withdrawal transactions can be refunded",
            });
            continue;
          }

          if (transaction.status !== TransactionStatus.Failed) {
            results.push({
              transactionId,
              status: "failed",
              message: `Cannot refund transaction with status '${transaction.status}'. Only failed transactions are eligible.`,
            });
            continue;
          }

          const amount = parseFloat(transaction.amount);
          const { fee } = await calculateFee(amount);
          const refundAmount = parseFloat((amount - fee).toFixed(2));
          if (refundAmount <= 0) {
            results.push({
              transactionId,
              status: "failed",
              message: "Refund amount after fees is zero or negative",
            });
            continue;
          }

          await transactionModel.updateStatus(
            transactionId,
            TransactionStatus.Completed,
          );

          results.push({ transactionId, status: "success" });
        } catch (error) {
          results.push({
            transactionId,
            status: "failed",
            message: error instanceof Error ? error.message : "Unknown error",
          });
        }
      }

      const succeeded = results.filter((r) => r.status === "success").length;
      const failed = results.length - succeeded;

      return res.json({
        message: "Bulk refund completed",
        summary: { total: results.length, succeeded, failed },
        results,
      });
    } catch (error) {
      logger.error("Error bulk refunding transactions:", error);
      throw createError(ERROR_CODES.INTERNAL_ERROR, "Internal server error");
    }
  },
);

/**
 * =========================
 * QUEUES & DLQ
 * =========================
 */

// GET /api/admin/queues/dlq
router.get(
  "/queues/dlq",
  requireAdmin,
  logAdminAction("VIEW_DLQ"),
  dlqInspectorHandler,
);

// Per-provider pause/resume for maintenance windows (#2282):
//   POST /api/admin/queues/:provider/pause
//   POST /api/admin/queues/:provider/resume
//   GET  /api/admin/queues/:provider/status
//   GET  /api/admin/queues/paused
router.use(
  "/queues",
  requireAdmin,
  createQueueControlRouter({
    control: providerQueueControl,
    audit: (entry) => auditService.logAdminAction(entry),
  }),
);

/**
 * =========================
 * LIQUIDITY MANAGEMENT
 * =========================
 */

// GET /api/admin/liquidity/transfers
router.get(
  "/liquidity/transfers",
  requireAdmin,
  logAdminAction("LIST_LIQUIDITY_TRANSFERS"),
  async (req: Request, res: Response) => {
    try {
      const limit = Number(req.query.limit) || 50;
      const offset = Number(req.query.offset) || 0;
      const transfers = await getLiquidityTransfers(limit, offset);
      res.json({ transfers });
    } catch (err) {
      logger.error("[liquidity] Failed to list transfers:", err);
      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        "Failed to retrieve liquidity transfers",
      );
    }
  },
);

// POST /api/admin/liquidity/transfers
router.post(
  "/liquidity/transfers",
  requireAdmin,
  logAdminAction("MANUAL_LIQUIDITY_TRANSFER"),
  async (req: Request, res: Response) => {
    try {
      const { fromProvider, toProvider, amount, note } = req.body;
      const admin = (req as AuthRequest).user;

      if (!admin) {
        throw createError(ERROR_CODES.UNAUTHORIZED, "Authentication required", {
          message: "Authentication required",
        });
      }
      if (!fromProvider || !toProvider || !amount) {
        throw createError(
          ERROR_CODES.INVALID_INPUT,
          "fromProvider, toProvider, and amount are required",
          {
            message: "fromProvider, toProvider, and amount are required",
          },
        );
      }
      if (fromProvider === toProvider) {
        throw createError(
          ERROR_CODES.INVALID_INPUT,
          "fromProvider and toProvider must be different",
          {
            message: "fromProvider and toProvider must be different",
          },
        );
      }
      if (typeof amount !== "number" || amount <= 0) {
        throw createError(
          ERROR_CODES.INVALID_INPUT,
          "amount must be a positive number",
          {
            message: "amount must be a positive number",
          },
        );
      }

      const result = await triggerManualTransfer(
        fromProvider,
        toProvider,
        amount,
        admin.id,
        note,
      );
      res.status(201).json({ message: "Transfer initiated", ...result });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Transfer failed";
      logger.error("[liquidity] Manual transfer error:", err);
      throw createError(ERROR_CODES.INTERNAL_ERROR, msg);
    }
  },
);

/**
 * =========================
 * CSV RECONCILIATION
 * =========================
 */

// POST /api/admin/reconcile
router.post(
  "/reconcile",
  requireAdmin,
  logAdminAction("CSV_RECONCILIATION"),
  csvUpload.single("csv") as any,
  async (req: Request, res: Response) => {
    try {
      if (!req.file) {
        throw createError(ERROR_CODES.INVALID_INPUT, "No file uploaded", {
          error: "No file uploaded",
          message: "Please upload a CSV file with field name 'csv'",
        });
      }

      // Parse optional date range from query params
      const dateRange = {
        start: req.query.start_date as string | undefined,
        end: req.query.end_date as string | undefined,
      };

      // Parse CSV
      const providerRows = await parseCSV(req.file.buffer);

      if (providerRows.length === 0) {
        throw createError(ERROR_CODES.INVALID_INPUT, "Empty CSV", {
          error: "Empty CSV",
          message: "The uploaded CSV file contains no data rows",
        });
      }

      // Perform reconciliation
      const result = await reconcileTransactions(providerRows, dateRange);

      // Log reconciliation summary
      console.log("[CSV RECONCILIATION]", {
        adminId: (req as AuthRequest).user?.id,
        filename: req.file.originalname,
        summary: result.summary,
        timestamp: new Date().toISOString(),
      });

      res.json({
        message: "Reconciliation completed successfully",
        result,
      });
    } catch (error: any) {
      logger.error("[CSV RECONCILIATION ERROR]", error);

      if (error.statusCode) {
        throw error;
      }

      if (error instanceof Error) {
        throw createError(ERROR_CODES.INTERNAL_ERROR, "Reconciliation failed", {
          error: "Reconciliation failed",
          message: error.message,
        });
      }

      throw createError(ERROR_CODES.INTERNAL_ERROR, "Reconciliation failed", {
        error: "Reconciliation failed",
        message: "An unexpected error occurred during reconciliation",
      });
    }
  },
);

/**
 * =========================
 * PROVIDER RECONCILIATION
 * =========================
 */

const providerReconciliationService = new ProviderReconciliationService();

// GET /api/admin/reconciliation/runs - List reconciliation runs
router.get(
  "/reconciliation/runs",
  requireAdmin,
  logAdminAction("LIST_RECONCILIATION_RUNS"),
  async (req: Request, res: Response) => {
    try {
      const page = Number(req.query.page) || 1;
      const limit = Number(req.query.limit) || 20;
      const provider = req.query.provider as string | undefined;

      const offset = (page - 1) * limit;
      const runs = await providerReconciliationService.getReconciliationHistory(
        provider,
        limit,
      );

      // Apply pagination
      const paginatedRuns = runs.slice(offset, offset + limit);
      const total = runs.length;

      res.json({
        data: paginatedRuns,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        },
      });
    } catch (error) {
      logger.error("Error fetching reconciliation runs:", error);
      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        "Failed to fetch reconciliation runs",
      );
    }
  },
);

// GET /api/admin/reconciliation/alerts - List reconciliation alerts
router.get(
  "/reconciliation/alerts",
  requireAdmin,
  logAdminAction("LIST_RECONCILIATION_ALERTS"),
  async (req: Request, res: Response) => {
    try {
      const page = Number(req.query.page) || 1;
      const limit = Number(req.query.limit) || 50;
      const status = req.query.status as string | undefined;
      const severity = req.query.severity as string | undefined;

      const alerts = await providerReconciliationService.getPendingAlerts(1000); // Get more to filter

      // Apply filters
      let filteredAlerts = alerts;
      if (status) {
        filteredAlerts = filteredAlerts.filter(
          (alert) => alert.status === status,
        );
      }
      if (severity) {
        filteredAlerts = filteredAlerts.filter(
          (alert) => alert.severity === severity,
        );
      }

      // Apply pagination
      const offset = (page - 1) * limit;
      const paginatedAlerts = filteredAlerts.slice(offset, offset + limit);

      res.json({
        data: paginatedAlerts,
        pagination: {
          total: filteredAlerts.length,
          page,
          limit,
          totalPages: Math.ceil(filteredAlerts.length / limit),
        },
      });
    } catch (error) {
      logger.error("Error fetching reconciliation alerts:", error);
      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        "Failed to fetch reconciliation alerts",
      );
    }
  },
);
// PATCH /api/admin/reconciliation/alerts/:id - Review reconciliation alert
router.patch(
  "/reconciliation/alerts/:id",
  requireAdmin,
  logAdminAction("REVIEW_RECONCILIATION_ALERT"),
  async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { status, review_notes } = req.body;
      const adminUser = (req as AuthRequest).user;

      if (!adminUser) {
        throw createError(ERROR_CODES.UNAUTHORIZED, "Authentication required", {
          message: "Authentication required",
        });
      }

      const allowedStatuses = ["reviewed", "dismissed", "resolved"];
      if (!allowedStatuses.includes(status)) {
        throw createError(
          ERROR_CODES.INVALID_INPUT,
          `Status must be one of: ${allowedStatuses.join(", ")}`,
          {
            message: `Status must be one of: ${allowedStatuses.join(", ")}`,
          },
        );
      }

      if (
        !review_notes ||
        typeof review_notes !== "string" ||
        review_notes.trim().length === 0
      ) {
        throw createError(
          ERROR_CODES.INVALID_INPUT,
          "Review notes are required",
          {
            message: "Review notes are required",
          },
        );
      }

      await providerReconciliationService.reviewAlert(
        id,
        status,
        review_notes.trim(),
        adminUser.id,
      );

      res.json({ message: "Alert reviewed successfully" });
    } catch (error) {
      logger.error("Error reviewing reconciliation alert:", error);
      throw createError(ERROR_CODES.INTERNAL_ERROR, "Failed to review alert");
    }
  },
);

// POST /api/admin/reconciliation/manual - Run manual reconciliation
router.post(
  "/reconciliation/manual",
  requireAdmin,
  logAdminAction("RUN_MANUAL_RECONCILIATION"),
  async (req: Request, res: Response) => {
    try {
      const { provider, report_date } = req.body;

      if (!provider || !report_date) {
        throw createError(
          ERROR_CODES.INVALID_INPUT,
          "Provider and report_date are required",
          {
            message: "Provider and report_date are required",
          },
        );
      }

      const reportDate = new Date(report_date);
      if (isNaN(reportDate.getTime())) {
        throw createError(
          ERROR_CODES.INVALID_INPUT,
          "Invalid report_date format. Use ISO date string.",
          {
            message: "Invalid report_date format. Use ISO date string.",
          },
        );
      }

      const { runManualProviderReconciliation } =
        await import("../jobs/providerReconciliationJob.js");
      const result = await runManualProviderReconciliation(
        provider,
        reportDate,
      );

      res.json({
        message: "Manual reconciliation completed",
        result,
      });
    } catch (error) {
      logger.error("Error running manual reconciliation:", error);
      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        "Manual reconciliation failed",
        {
          message: "Manual reconciliation failed",
          error: error instanceof Error ? error.message : "Unknown error",
        },
      );
    }
  },
);

// GET /api/admin/reconciliation/configs - List provider report configs
router.get(
  "/reconciliation/configs",
  requireAdmin,
  logAdminAction("LIST_RECONCILIATION_CONFIGS"),
  async (req: Request, res: Response) => {
    try {
      const configs = await providerReconciliationService.getProviderConfigs();
      res.json({ data: configs });
    } catch (error) {
      logger.error("Error fetching reconciliation configs:", error);
      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        "Failed to fetch reconciliation configs",
      );
    }
  },
);

/**
 * =========================
 * HEALTH & MONITORING
 * =========================
 */

// GET /api/admin/providers/health
router.get(
  "/providers/health",
  requireAdmin,
  logAdminAction("GET_PROVIDER_HEALTH"),
  async (req: Request, res: Response) => {
    try {
      const timestamp = new Date().toISOString();
      const mobileMoneyService = new MobileMoneyService();

      // Get failover stats
      let providers = {};
      try {
        providers = mobileMoneyService.getFailoverStats();
      } catch (err) {
        logger.error("Error fetching failover stats:", err);
      }

      // Get queue stats
      let queue = { status: "unknown", stats: {} };
      try {
        const queueStats = await getQueueStats();
        queue = {
          status: queueStats.failed > 100 ? "degraded" : "healthy",
          stats: queueStats,
        };
      } catch (err) {
        logger.error("Error fetching queue stats:", err);
      }

      // Get Redis status
      const redis = { status: "unknown" };
      try {
        if (redisClient.isOpen) {
          await redisClient.ping();
          redis.status = "ok";
        } else {
          redis.status = "closed";
        }
      } catch (err) {
        logger.error("Error checking Redis status:", err);
        redis.status = "down";
      }

      // Get database replica health
      let database: {
        primary: string;
        replicas: { url: string; healthy: boolean }[];
      } = {
        primary: "unknown",
        replicas: [],
      };
      try {
        const replicaHealth = await checkReplicaHealth();
        database = {
          primary: "ok", // Primary is assumed ok if we can query replicas
          replicas: replicaHealth,
        };
      } catch (err) {
        logger.error("Error checking database health:", err);
      }

      // Stage latency breakdown (#2686). Currently reports whatever has
      // been recorded against `transaction_stage_duration_seconds`; no
      // code path in this codebase records it yet (see the comment on
      // that histogram in src/monitoring/metrics.ts), so today this is
      // an empty/zeroed breakdown until a real stage pipeline exists.
      let stageLatency = {};
      try {
        stageLatency = await getTransactionStageQuantiles();
      } catch (err) {
        logger.error("Error computing transaction stage latency:", err);
      }

      res.json({
        status: "healthy",
        timestamp,
        providers,
        queue,
        redis,
        database,
        stageLatency,
      });
    } catch (err) {
      logger.error("Health check error:", err);
      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        "Failed to retrieve health data",
        {
          status: "error",
          message: "Failed to retrieve health data",
          timestamp: new Date().toISOString(),
        },
      );
    }
  },
);

/**
 * =========================
 * FINANCIAL DASHBOARD
 * =========================
 */

// GET /api/admin/financial/pnl - last 30 days of daily PnL snapshots
router.get(
  "/financial/pnl",
  requireAdmin,
  async (_req: Request, res: Response) => {
    try {
      const { queryRead } = await import("../config/database.js");
      const result = await queryRead<{
        report_date: string;
        user_fees: string;
        provider_fees: string;
        pnl: string;
      }>(
        `SELECT report_date, user_fees, provider_fees, pnl
         FROM daily_pnl_snapshots
         WHERE report_date >= CURRENT_DATE - INTERVAL '29 days'
         ORDER BY report_date ASC`,
        [],
      );

      const rows = result.rows.map((r) => ({
        date: r.report_date,
        feesCollected: parseFloat(r.user_fees),
        providerCosts: parseFloat(r.provider_fees),
        netProfit: parseFloat(r.pnl),
      }));

      const totals = rows.reduce(
        (acc, r) => ({
          feesCollected: acc.feesCollected + r.feesCollected,
          providerCosts: acc.providerCosts + r.providerCosts,
          netProfit: acc.netProfit + r.netProfit,
        }),
        { feesCollected: 0, providerCosts: 0, netProfit: 0 },
      );

      res.json({ rows, totals });
    } catch (err) {
      logger.error("[financial/pnl]", err);
      throw createError(ERROR_CODES.INTERNAL_ERROR, "Failed to fetch PnL data");
    }
  },
);

// GET /api/admin/financial/dashboard - self-contained HTML dashboard
router.get(
  "/financial/dashboard",
  requireAdmin,
  (_req: Request, res: Response) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Financial Dashboard</title>
<script src="https://cdn.jsdelivr.net/npm/chart.js@4/dist/chart.umd.min.js"></script>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;padding:24px}
  h1{font-size:1.4rem;font-weight:600;margin-bottom:20px;color:#f8fafc}
  .cards{display:grid;grid-template-columns:repeat(3,1fr);gap:16px;margin-bottom:28px}
  .card{background:#1e293b;border-radius:10px;padding:20px}
  .card .label{font-size:.75rem;color:#94a3b8;text-transform:uppercase;letter-spacing:.05em;margin-bottom:6px}
  .card .value{font-size:1.6rem;font-weight:700}
  .green{color:#34d399}.red{color:#f87171}.blue{color:#60a5fa}
  .chart-box{background:#1e293b;border-radius:10px;padding:20px}
  .chart-box h2{font-size:.9rem;color:#94a3b8;margin-bottom:16px;font-weight:500}
  #status{font-size:.75rem;color:#64748b;margin-top:14px;text-align:right}
  .error{color:#f87171;padding:20px;background:#1e293b;border-radius:10px}
  .copy-icon{cursor:pointer;color:#60a5fa;opacity:0.6;transition:opacity .2s}
  .copy-icon:hover{opacity:1}
  .toast{position:fixed;bottom:80px;left:50%;transform:translateX(-50%);background:#34d399;color:#0f172a;padding:10px 20px;border-radius:6px;font-weight:600;font-size:.85rem;z-index:1000;opacity:0;transition:opacity .3s}
  .toast.show{opacity:1}
 </style>
</head>
<body>
<h1>Financial Health — Last 30 Days</h1>
<div class="cards">
  <div class="card"><div class="label">Fees Collected</div><div class="value green" id="totalFees">—</div></div>
  <div class="card"><div class="label">Provider Costs</div><div class="value red" id="totalCosts">—</div></div>
  <div class="card"><div class="label">Net Profit</div><div class="value blue" id="totalProfit">—</div></div>
</div>
<div class="chart-box">
  <h2>Daily Breakdown</h2>
  <canvas id="chart" height="90"></canvas>
</div>
<div class="chart-box" style="margin-top: 24px;">
  <h2>Transaction Search</h2>
  <div style="display:flex;gap:8px;margin-bottom:16px;">
    <input type="text" id="txSearch" placeholder="Enter Transaction Reference..." style="flex:1;background:#0f172a;border:1px solid #334155;color:#f8fafc;padding:8px 12px;border-radius:6px;">
    <button onclick="searchTx()" style="background:#3b82f6;color:white;border:none;padding:8px 16px;border-radius:6px;cursor:pointer;font-weight:600;">Search</button>
  </div>
  <div id="txResults" style="font-size:0.85rem;">
    <table style="width:100%;border-collapse:collapse;display:none;margin-top:10px;" id="txTable">
      <thead>
        <tr style="text-align:left;color:#94a3b8;border-bottom:1px solid #334155;">
          <th style="padding:8px 4px;">Reference</th>
          <th style="padding:8px 4px;">Type</th>
          <th style="padding:8px 4px;">Amount</th>
          <th style="padding:8px 4px;">Status</th>
          <th style="padding:8px 4px;">Date</th>
        </tr>
      </thead>
      <tbody id="txBody"></tbody>
    </table>
    <div id="txEmpty" style="color:#64748b;text-align:center;padding:20px;">Enter a reference number to search</div>
  </div>
</div>
 <div id="toast" class="toast">Copied!</div>
 <div id="status"></div>
<script>
const fmt = (n) => '$' + n.toLocaleString('en-US', {minimumFractionDigits:2, maximumFractionDigits:2});
let pollInterval = null;

async function load() {
  try {
    const r = await fetch('/api/admin/financial/pnl', {credentials:'include'});
    if (r.status === 401 || r.status === 403) {
      if (pollInterval) clearInterval(pollInterval);
      document.querySelector('.chart-box').innerHTML = '<div class="error" style="text-align:center;padding:24px;"><h3>Session Expired</h3><p style="margin:12px 0 16px;color:#94a3b8;">Your administrative session has timed out. Please log in again to continue.</p><a href="/api/auth/login" style="display:inline-block;background:#3b82f6;color:white;padding:8px 16px;border-radius:6px;text-decoration:none;font-weight:600;">Log In</a></div>';
      return;
    }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const {rows, totals} = await r.json();

    document.getElementById('totalFees').textContent = fmt(totals.feesCollected);
    document.getElementById('totalCosts').textContent = fmt(totals.providerCosts);
    document.getElementById('totalProfit').textContent = fmt(totals.netProfit);
    document.getElementById('totalProfit').className = 'value ' + (totals.netProfit >= 0 ? 'green' : 'red');

    const labels = rows.map(r => r.date);
    new Chart(document.getElementById('chart'), {
      type: 'bar',
      data: {
        labels,
        datasets: [
          {label:'Fees Collected', data: rows.map(r=>r.feesCollected), backgroundColor:'rgba(52,211,153,.7)', borderRadius:3},
          {label:'Provider Costs', data: rows.map(r=>r.providerCosts), backgroundColor:'rgba(248,113,113,.7)', borderRadius:3},
          {label:'Net Profit', data: rows.map(r=>r.netProfit), type:'line', borderColor:'#60a5fa', backgroundColor:'rgba(96,165,250,.15)', tension:.3, fill:true, pointRadius:3},
        ]
      },
      options: {
        responsive:true,
        interaction:{mode:'index',intersect:false},
        plugins:{legend:{labels:{color:'#94a3b8',font:{size:12}}}},
        scales:{
          x:{ticks:{color:'#64748b',maxRotation:45},grid:{color:'rgba(255,255,255,.05)'}},
          y:{ticks:{color:'#64748b',callback:v=>'\$'+v.toLocaleString()},grid:{color:'rgba(255,255,255,.05)'}}
        }
      }
    });

    document.getElementById('status').textContent = 'Updated ' + new Date().toLocaleTimeString();
  } catch(e) {
    document.querySelector('.chart-box').innerHTML = '<div class="error">Failed to load data: ' + e.message + '</div>';
  }
}

function copyRef(ref) {
   navigator.clipboard.writeText(ref).then(() => {
     const toast = document.getElementById('toast');
     toast.classList.add('show');
     setTimeout(() => toast.classList.remove('show'), 2000);
   }).catch(err => {
     logger.error('Failed to copy:', err);
   });
 }

 async function searchTx() {
  const ref = document.getElementById('txSearch').value.trim();
  if (!ref) return;
  
  const table = document.getElementById('txTable');
  const body = document.getElementById('txBody');
  const empty = document.getElementById('txEmpty');
  
  empty.textContent = 'Searching...';
  empty.style.display = 'block';
  table.style.display = 'none';
  
  try {
    const r = await fetch('/api/admin/transactions?reference=' + encodeURIComponent(ref), {credentials:'include'});
    if (r.status === 401 || r.status === 403) {
      empty.innerHTML = 'Session expired. Please <a href="/api/auth/login" style="color:#60a5fa;">log in</a> again.';
      return;
    }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const {data} = await r.json();
    
    if (!data || data.length === 0) {
      empty.textContent = 'No transaction found with reference: ' + ref;
      return;
    }
    
    body.innerHTML = '';
    data.forEach(tx => {
      const tr = document.createElement('tr');
      tr.style.borderBottom = '1px solid #1e293b';
      const statusBg = tx.status === 'completed' ? 'rgba(52,211,153,.2)' : 
                       tx.status === 'pending' ? 'rgba(250,204,21,.2)' : 
                       tx.status === 'failed' ? 'rgba(248,113,113,.2)' : 'rgba(148,163,184,.2)';
      const statusColor = tx.status === 'completed' ? '#34d399' : 
                         tx.status === 'pending' ? '#fbbf24' : 
                         tx.status === 'failed' ? '#f87171' : '#94a3b8';
      
       tr.innerHTML = \`
         <td style="padding:12px 4px;font-family:monospace;color:#60a5fa">
           <span class="ref-text">\${tx.referenceNumber}</span>
           <span class="copy-icon" title="Copy reference" onclick="copyRef('\${tx.referenceNumber}')" style="margin-left:8px">📋</span>
         </td>
         <td style="padding:12px 4px;text-transform:capitalize;">\${tx.type}</td>
         <td style="padding:12px 4px;font-weight:600;">\${tx.amount}</td>
         <td style="padding:12px 4px;"><span style="padding:2px 8px;border-radius:4px;font-size:0.7rem;font-weight:600;background:\${statusBg};color:\${statusColor}">\${tx.status.toUpperCase()}</span></td>
         <td style="padding:12px 4px;color:#64748b">\${new Date(tx.createdAt).toLocaleDateString()}</td>
       \`;
      body.appendChild(tr);
    });
    
    table.style.display = 'table';
    empty.style.display = 'none';
  } catch (e) {
    empty.textContent = 'Error: ' + e.message;
  }
}

document.getElementById('txSearch').onkeydown = (e) => { if(e.key === 'Enter') searchTx(); };

load();
pollInterval = setInterval(load, 60000);
</script>
</body>
</html>`);
  },
);

type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; message: string };

const complianceStatuses: ComplianceDocumentStatus[] = [
  "draft",
  "published",
  "archived",
];

const normalizeString = (
  value: unknown,
  field: string,
  required: boolean,
): ValidationResult<string | null | undefined> => {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null)
    return required
      ? { ok: false, message: `${field} is required` }
      : { ok: true, value: null };
  if (typeof value !== "string")
    return { ok: false, message: `${field} must be a string` };

  const trimmed = value.trim();
  if (required && trimmed.length === 0)
    return { ok: false, message: `${field} is required` };

  return { ok: true, value: trimmed.length === 0 ? null : trimmed };
};

const getCountryValue = (source: Record<string, unknown>) => {
  if (Object.prototype.hasOwnProperty.call(source, "countryCode"))
    return source.countryCode;
  if (Object.prototype.hasOwnProperty.call(source, "country_code"))
    return source.country_code;
  return source.country;
};

const normalizeCountry = (
  value: unknown,
): ValidationResult<string | null | undefined> => {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null) return { ok: true, value: null };
  if (typeof value !== "string")
    return { ok: false, message: "country must be a string" };

  const normalized = value.trim().toUpperCase();
  if (normalized.length === 0) return { ok: true, value: null };
  if (!/^[A-Z]{2}$/.test(normalized)) {
    return { ok: false, message: "country must be a 2-letter code" };
  }

  return { ok: true, value: normalized };
};

const normalizeTags = (
  value: unknown,
): ValidationResult<string[] | undefined> => {
  if (value === undefined) return { ok: true, value: undefined };

  const rawTags = typeof value === "string" ? value.split(",") : value;
  if (!Array.isArray(rawTags))
    return {
      ok: false,
      message: "tags must be an array or comma-separated string",
    };

  const tags: string[] = [];
  for (const tag of rawTags) {
    if (typeof tag !== "string")
      return { ok: false, message: "tags must contain only strings" };
    const normalized = tag.trim().toLowerCase();
    if (normalized.length > 0 && !tags.includes(normalized))
      tags.push(normalized);
  }

  return { ok: true, value: tags };
};

const normalizeStatus = (
  value: unknown,
): ValidationResult<ComplianceDocumentStatus | undefined> => {
  if (value === undefined) return { ok: true, value: undefined };
  if (
    typeof value !== "string" ||
    !complianceStatuses.includes(value as ComplianceDocumentStatus)
  ) {
    return {
      ok: false,
      message: "status must be draft, published, or archived",
    };
  }

  return { ok: true, value: value as ComplianceDocumentStatus };
};

const validateComplianceCreate = (
  body: Record<string, unknown>,
): ValidationResult<ComplianceDocumentCreateInput> => {
  const title = normalizeString(body.title, "title", true);
  if (!title.ok)
    return title as ValidationResult<ComplianceDocumentCreateInput>;

  const docBody = normalizeString(body.body, "body", true);
  if (!docBody.ok)
    return docBody as ValidationResult<ComplianceDocumentCreateInput>;

  const summary = normalizeString(body.summary, "summary", false);
  if (!summary.ok)
    return summary as ValidationResult<ComplianceDocumentCreateInput>;

  const provider = normalizeString(body.provider, "provider", false);
  if (!provider.ok)
    return provider as ValidationResult<ComplianceDocumentCreateInput>;
  if (provider.value && provider.value.length > 100) {
    return { ok: false, message: "provider must be 100 characters or fewer" };
  }

  const sourceUrl = normalizeString(
    body.sourceUrl ?? body.source_url,
    "sourceUrl",
    false,
  );
  if (!sourceUrl.ok)
    return sourceUrl as ValidationResult<ComplianceDocumentCreateInput>;

  const country = normalizeCountry(getCountryValue(body));
  if (!country.ok)
    return country as ValidationResult<ComplianceDocumentCreateInput>;

  const tags = normalizeTags(body.tags);
  if (!tags.ok) return tags as ValidationResult<ComplianceDocumentCreateInput>;

  const status = normalizeStatus(body.status);
  if (!status.ok)
    return status as ValidationResult<ComplianceDocumentCreateInput>;

  return {
    ok: true,
    value: {
      title: title.value as string,
      body: docBody.value as string,
      summary: summary.value ?? null,
      provider: provider.value ?? null,
      sourceUrl: sourceUrl.value ?? null,
      countryCode: country.value ?? null,
      tags: tags.value ?? [],
      status: status.value,
    },
  };
};

const validateComplianceUpdate = (
  body: Record<string, unknown>,
): ValidationResult<ComplianceDocumentUpdateInput> => {
  const allowedFields = new Set([
    "title",
    "summary",
    "body",
    "country",
    "countryCode",
    "country_code",
    "provider",
    "tags",
    "sourceUrl",
    "source_url",
    "status",
  ]);
  const invalidField = Object.keys(body).find((key) => !allowedFields.has(key));
  if (invalidField)
    return { ok: false, message: `Invalid field: ${invalidField}` };

  const input: ComplianceDocumentUpdateInput = {};

  if (Object.prototype.hasOwnProperty.call(body, "title")) {
    const title = normalizeString(body.title, "title", true);
    if (!title.ok)
      return title as ValidationResult<ComplianceDocumentUpdateInput>;
    input.title = title.value as string;
  }

  if (Object.prototype.hasOwnProperty.call(body, "body")) {
    const docBody = normalizeString(body.body, "body", true);
    if (!docBody.ok)
      return docBody as ValidationResult<ComplianceDocumentUpdateInput>;
    input.body = docBody.value as string;
  }

  if (Object.prototype.hasOwnProperty.call(body, "summary")) {
    const summary = normalizeString(body.summary, "summary", false);
    if (!summary.ok)
      return summary as ValidationResult<ComplianceDocumentUpdateInput>;
    input.summary = summary.value ?? null;
  }

  if (Object.prototype.hasOwnProperty.call(body, "provider")) {
    const provider = normalizeString(body.provider, "provider", false);
    if (!provider.ok)
      return provider as ValidationResult<ComplianceDocumentUpdateInput>;
    if (provider.value && provider.value.length > 100) {
      return { ok: false, message: "provider must be 100 characters or fewer" };
    }
    input.provider = provider.value ?? null;
  }

  if (
    Object.prototype.hasOwnProperty.call(body, "sourceUrl") ||
    Object.prototype.hasOwnProperty.call(body, "source_url")
  ) {
    const sourceUrl = normalizeString(
      body.sourceUrl ?? body.source_url,
      "sourceUrl",
      false,
    );
    if (!sourceUrl.ok)
      return sourceUrl as ValidationResult<ComplianceDocumentUpdateInput>;
    input.sourceUrl = sourceUrl.value ?? null;
  }

  if (
    Object.prototype.hasOwnProperty.call(body, "country") ||
    Object.prototype.hasOwnProperty.call(body, "countryCode") ||
    Object.prototype.hasOwnProperty.call(body, "country_code")
  ) {
    const country = normalizeCountry(getCountryValue(body));
    if (!country.ok)
      return country as ValidationResult<ComplianceDocumentUpdateInput>;
    input.countryCode = country.value ?? null;
  }

  if (Object.prototype.hasOwnProperty.call(body, "tags")) {
    const tags = normalizeTags(body.tags);
    if (!tags.ok)
      return tags as ValidationResult<ComplianceDocumentUpdateInput>;
    input.tags = tags.value ?? [];
  }

  if (Object.prototype.hasOwnProperty.call(body, "status")) {
    const status = normalizeStatus(body.status);
    if (!status.ok)
      return status as ValidationResult<ComplianceDocumentUpdateInput>;
    input.status = status.value;
  }

  if (Object.keys(input).length === 0)
    return { ok: false, message: "At least one field is required" };

  return { ok: true, value: input };
};

const getQueryString = (value: unknown) => {
  if (Array.isArray(value)) return value[0];
  return typeof value === "string" ? value.trim() : undefined;
};

const parsePositiveInt = (value: unknown, fallback: number, max?: number) => {
  const raw = getQueryString(value);
  const parsed = raw ? parseInt(raw, 10) : fallback;
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return max ? Math.min(parsed, max) : parsed;
};

router.get(
  "/compliance/knowledge-base",
  requireAdmin,
  (_req: Request, res: Response) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Compliance Knowledge Base</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}body{font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;padding:24px}h1{font-size:1.4rem;font-weight:600;margin-bottom:8px;color:#f8fafc}.sub{color:#94a3b8;margin-bottom:20px}.grid{display:grid;grid-template-columns:340px 1fr;gap:18px}.panel{background:#1e293b;border-radius:10px;padding:18px}.row{display:flex;gap:8px;margin-bottom:10px}input,select,textarea{width:100%;background:#0f172a;border:1px solid #334155;color:#f8fafc;padding:9px 11px;border-radius:6px}textarea{min-height:120px;resize:vertical}button{background:#3b82f6;color:white;border:none;padding:9px 13px;border-radius:6px;cursor:pointer;font-weight:600}button.secondary{background:#475569}button.danger{background:#dc2626}.doc{border-bottom:1px solid #334155;padding:13px 0;cursor:pointer}.doc:hover h3{color:#93c5fd}.doc h3{font-size:1rem;margin-bottom:5px}.meta,.empty{font-size:.8rem;color:#94a3b8}.pill{display:inline-block;background:#334155;color:#cbd5e1;border-radius:999px;padding:2px 8px;margin:4px 4px 0 0;font-size:.72rem}.status{float:right;text-transform:uppercase;color:#60a5fa}.actions{display:flex;gap:8px;margin-top:12px}.message{margin-top:10px;color:#94a3b8;font-size:.85rem}.error{color:#f87171}.success{color:#34d399}@media(max-width:900px){.grid{grid-template-columns:1fr}}
</style>
</head>
<body>
<h1>Compliance Knowledge Base</h1>
<div class="sub">Local-law and regulation document portal for admin teams.</div>
<div class="grid">
  <div class="panel">
    <div class="row"><input id="search" placeholder="Search title, body, provider, tags"><button onclick="loadDocs()">Search</button></div>
    <div class="row"><select id="country"><option value="">All countries</option></select><select id="provider"><option value="">All providers</option></select></div>
    <div class="row"><select id="tag"><option value="">All tags</option></select><select id="status"><option value="">Active docs</option><option>draft</option><option>published</option><option>archived</option></select></div>
    <div id="docs"></div>
  </div>
  <div class="panel">
    <input id="docId" type="hidden">
    <div class="row"><input id="title" placeholder="Title"><select id="docStatus"><option>published</option><option>draft</option><option>archived</option></select></div>
    <div class="row"><input id="docCountry" placeholder="Country code"><input id="docProvider" placeholder="Provider"></div>
    <input id="docTags" placeholder="Tags, comma separated" style="margin-bottom:10px">
    <input id="sourceUrl" placeholder="Source URL" style="margin-bottom:10px">
    <textarea id="summary" placeholder="Summary" style="margin-bottom:10px"></textarea>
    <textarea id="body" placeholder="Document body"></textarea>
    <div class="actions"><button onclick="saveDoc()">Save</button><button class="secondary" onclick="resetForm()">New</button><button class="danger" onclick="archiveDoc()">Archive</button></div>
    <div id="message" class="message"></div>
  </div>
</div>
<script>
const api = '/api/admin/compliance/docs';
const el = id => document.getElementById(id);
function esc(v){return String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function params(){const p = new URLSearchParams();['search','country','provider','tag','status'].forEach(id => {const v = el(id).value.trim(); if(v) p.set(id, v);}); return p;}
function setMessage(text, cls){el('message').className = 'message ' + (cls || ''); el('message').textContent = text;}
async function loadFacets(){const r = await fetch(api + '/facets', {credentials:'include'}); if(!r.ok) return; const f = await r.json(); fill('country', f.countries); fill('provider', f.providers); fill('tag', f.tags);}
function fill(id, values){const first = el(id).options[0].outerHTML; el(id).innerHTML = first + (values || []).map(v => '<option value="' + esc(v) + '">' + esc(v) + '</option>').join('');}
async function loadDocs(){const r = await fetch(api + '?' + params().toString(), {credentials:'include'}); const box = el('docs'); if(r.status===401||r.status===403){box.innerHTML='<div class="empty error">Session expired. Please <a href="/api/auth/login" style="color:#60a5fa;">log in</a> again.</div>'; return;} if(!r.ok){box.innerHTML='<div class="empty error">Failed to load documents</div>'; return;} const json = await r.json(); if(!json.data.length){box.innerHTML='<div class="empty">No documents found</div>'; return;} box.innerHTML = json.data.map(d => '<div class="doc" onclick="openDoc(\'' + d.id + '\')"><span class="status">' + esc(d.status) + '</span><h3>' + esc(d.title) + '</h3><div class="meta">' + esc(d.countryCode || 'Global') + ' · ' + esc(d.provider || 'Any provider') + '</div><div>' + (d.tags || []).map(t => '<span class="pill">' + esc(t) + '</span>').join('') + '</div></div>').join('');}
async function openDoc(id){const r = await fetch(api + '/' + encodeURIComponent(id), {credentials:'include'}); if(!r.ok){setMessage('Document not found','error'); return;} const d = await r.json(); el('docId').value=d.id; el('title').value=d.title || ''; el('docStatus').value=d.status || 'published'; el('docCountry').value=d.countryCode || ''; el('docProvider').value=d.provider || ''; el('docTags').value=(d.tags || []).join(', '); el('sourceUrl').value=d.sourceUrl || ''; el('summary').value=d.summary || ''; el('body').value=d.body || ''; setMessage('Loaded document','');}
async function saveDoc(){const id = el('docId').value; const payload = {title:el('title').value, status:el('docStatus').value, country:el('docCountry').value, provider:el('docProvider').value, tags:el('docTags').value, sourceUrl:el('sourceUrl').value, summary:el('summary').value, body:el('body').value}; const r = await fetch(id ? api + '/' + encodeURIComponent(id) : api, {method:id?'PATCH':'POST', headers:{'Content-Type':'application/json'}, credentials:'include', body:JSON.stringify(payload)}); const json = await r.json().catch(()=>({})); if(!r.ok){setMessage(json.message || 'Save failed','error'); return;} setMessage('Saved','success'); el('docId').value=json.id; await loadFacets(); await loadDocs();}
async function archiveDoc(){const id = el('docId').value; if(!id) return setMessage('Select a document first','error'); const r = await fetch(api + '/' + encodeURIComponent(id), {method:'DELETE', credentials:'include'}); if(!r.ok){setMessage('Archive failed','error'); return;} setMessage('Archived','success'); resetForm(); await loadFacets(); await loadDocs();}
function resetForm(){['docId','title','docCountry','docProvider','docTags','sourceUrl','summary','body'].forEach(id=>el(id).value=''); el('docStatus').value='published';}
['country','provider','tag','status'].forEach(id => el(id).onchange = loadDocs); el('search').onkeydown = e => { if(e.key === 'Enter') loadDocs(); };
loadFacets(); loadDocs();
</script>
</body>
</html>`);
  },
);

router.get(
  "/compliance/docs",
  requireAdmin,
  async (req: Request, res: Response) => {
    try {
      const page = parsePositiveInt(req.query.page, 1);
      const limit = parsePositiveInt(req.query.limit, 25, 100);
      const country = normalizeCountry(getQueryString(req.query.country));
      if (!country.ok) {
        const err = country as { ok: false; message: string };
        throw createError(ERROR_CODES.INVALID_INPUT, err.message, {
          message: err.message,
        });
      }

      const status = normalizeStatus(getQueryString(req.query.status));
      if (!status.ok) {
        const err = status as { ok: false; message: string };
        throw createError(ERROR_CODES.INVALID_INPUT, err.message, {
          message: err.message,
        });
      }

      const result = await complianceDocumentModel.list({
        country: country.value || undefined,
        provider: getQueryString(req.query.provider) || undefined,
        tag: getQueryString(req.query.tag)?.toLowerCase() || undefined,
        status: status.value,
        search: getQueryString(req.query.search) || undefined,
        limit,
        offset: (page - 1) * limit,
      });

      res.json({
        data: result.documents,
        pagination: {
          total: result.total,
          page,
          limit,
          totalPages: Math.ceil(result.total / limit),
        },
      });
    } catch (error) {
      logger.error("[compliance/docs:list]", error);
      if ((error as any).statusCode) {
        throw error;
      }
      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        "Failed to list compliance documents",
      );
    }
  },
);

router.get(
  "/compliance/docs/facets",
  requireAdmin,
  async (_req: Request, res: Response) => {
    try {
      res.json(await complianceDocumentModel.getFacets());
    } catch (error) {
      logger.error("[compliance/docs:facets]", error);
      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        "Failed to fetch compliance document facets",
        {
          message: "Failed to fetch compliance document facets",
        },
      );
    }
  },
);

router.get(
  "/compliance/docs/:id",
  requireAdmin,
  async (req: Request, res: Response) => {
    try {
      const document = await complianceDocumentModel.findById(req.params.id);
      if (!document) {
        throw createError(
          ERROR_CODES.NOT_FOUND,
          "Compliance document not found",
          {
            message: "Compliance document not found",
          },
        );
      }
      res.json(document);
    } catch (error) {
      logger.error("[compliance/docs:get]", error);
      if ((error as any).statusCode) {
        throw error;
      }
      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        "Failed to fetch compliance document",
      );
    }
  },
);

router.post(
  "/compliance/docs",
  requireAdmin,
  logAdminAction("CREATE_COMPLIANCE_DOCUMENT"),
  async (req: Request, res: Response) => {
    try {
      const validation = validateComplianceCreate(req.body ?? {});
      if (!validation.ok) {
        const err = validation as { ok: false; message: string };
        throw createError(ERROR_CODES.INVALID_INPUT, err.message, {
          message: err.message,
        });
      }

      const adminUser = (req as AuthRequest).user;
      const document = await complianceDocumentModel.create(
        validation.value,
        adminUser?.id,
      );
      res.status(201).json(document);
    } catch (error) {
      logger.error("[compliance/docs:create]", error);
      if ((error as any).statusCode) {
        throw error;
      }
      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        "Failed to create compliance document",
      );
    }
  },
);

router.patch(
  "/compliance/docs/:id",
  requireAdmin,
  logAdminAction("UPDATE_COMPLIANCE_DOCUMENT"),
  async (req: Request, res: Response) => {
    try {
      const validation = validateComplianceUpdate(req.body ?? {});
      if (!validation.ok) {
        const err = validation as { ok: false; message: string };
        throw createError(ERROR_CODES.INVALID_INPUT, err.message, {
          message: err.message,
        });
      }

      const adminUser = (req as AuthRequest).user;
      const document = await complianceDocumentModel.update(
        req.params.id,
        validation.value,
        adminUser?.id,
      );
      if (!document) {
        throw createError(
          ERROR_CODES.NOT_FOUND,
          "Compliance document not found",
          {
            message: "Compliance document not found",
          },
        );
      }
      res.json(document);
    } catch (error) {
      logger.error("[compliance/docs:update]", error);
      if ((error as any).statusCode) {
        throw error;
      }
      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        "Failed to update compliance document",
      );
    }
  },
);

/**
 * =========================
 * STELLAR OPERATIONS
 * =========================
 */

// POST /api/admin/stellar/enable-clawback
router.post(
  "/stellar/enable-clawback",
  requireAdmin,
  requireSuperAdmin,
  logAdminAction("ENABLE_STELLAR_CLAWBACK"),
  async (_req: Request, res: Response) => {
    try {
      const stellarService = new StellarService();
      await stellarService.enableClawback();
      res.json({ message: "Clawback capability enabled on issuance account" });
    } catch (err) {
      logger.error("Error enabling clawback:", err);
      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        "Failed to enable clawback capability",
        {
          message: "Failed to enable clawback capability",
          error: err instanceof Error ? err.message : "Unknown error",
        },
      );
    }
  },
);

// POST /api/admin/stellar/clawback
router.post(
  "/stellar/clawback",
  requireAdmin,
  logAdminAction("EXECUTE_STELLAR_CLAWBACK"),
  async (req: Request, res: Response) => {
    try {
      const { transactionId, reason } = req.body;

      if (!transactionId) {
        throw createError(
          ERROR_CODES.INVALID_INPUT,
          "transactionId is required",
          {
            message: "transactionId is required",
          },
        );
      }
      if (!reason) {
        throw createError(
          ERROR_CODES.INVALID_INPUT,
          "reason is required for clawback",
          {
            message: "reason is required for clawback",
          },
        );
      }

      const transaction = await transactionModel.findById(transactionId);
      if (!transaction) {
        throw createError(ERROR_CODES.NOT_FOUND, "Transaction not found", {
          message: "Transaction not found",
        });
      }

      if (transaction.status !== TransactionStatus.Completed) {
        throw createError(
          ERROR_CODES.INVALID_INPUT,
          `Cannot claw back transaction in status: ${transaction.status}`,
          {
            message: `Cannot claw back transaction in status: ${transaction.status}`,
          },
        );
      }

      const stellarService = new StellarService();
      const { hash } = await stellarService.executeClawback(
        transaction.stellarAddress,
        transaction.amount,
      );

      // Handle accounting reversal
      await ledgerService.postClawback(
        parseFloat(transaction.amount),
        transaction.referenceNumber,
        transaction.id,
        (req as AuthRequest).user?.id || "admin",
        reason,
      );

      // Update transaction status
      await transactionModel.updateStatus(
        transactionId,
        TransactionStatus.ClawedBack,
      );

      res.json({
        message: "Transaction clawed back successfully",
        stellarHash: hash,
        transactionId,
      });
    } catch (err) {
      logger.error("Error executing clawback:", err);
      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        "Failed to execute clawback",
        {
          message: "Failed to execute clawback",
          error: err instanceof Error ? err.message : "Unknown error",
        },
      );
    }
  },
);

// POST /api/admin/stellar/batch-payment
router.post(
  "/stellar/batch-payment",
  requireAdmin,
  logAdminAction("EXECUTE_STELLAR_BATCH_PAYMENT"),
  async (req: Request, res: Response) => {
    try {
      const { payments } = req.body; // Array of { destination, amount, memo }

      if (!Array.isArray(payments) || payments.length === 0) {
        throw createError(
          ERROR_CODES.INVALID_INPUT,
          "payments array is required and cannot be empty",
          {
            message: "payments array is required and cannot be empty",
          },
        );
      }

      if (payments.length > 50) {
        throw createError(
          ERROR_CODES.INVALID_INPUT,
          "Maximum 50 payments per batch allowed",
          {
            message: "Maximum 50 payments per batch allowed",
          },
        );
      }

      // Initialize HighThroughputService if needed
      if (!highThroughputService.isServiceInitialized()) {
        await highThroughputService.initialize();
      }

      const stellarIssuerSecret = process.env.STELLAR_ISSUER_SECRET;
      if (!stellarIssuerSecret) {
        throw new Error("STELLAR_ISSUER_SECRET not configured");
      }

      const issuerPublicKey =
        StellarSdk.Keypair.fromSecret(stellarIssuerSecret).publicKey();

      // 1. Create transactions in DB
      const transactionIds: string[] = [];
      for (const p of payments) {
        const tx = await transactionModel.create({
          type: "payment",
          amount: p.amount,
          stellarAddress: p.destination,
          provider: "stellar",
          status: TransactionStatus.Pending,
          metadata: { memo: p.memo, batch: true },
        });
        transactionIds.push(tx.id);
      }

      // 2. Prepare payments for HighThroughputService
      const paymentOptions = payments.map((p, index) => ({
        sourceAccount: issuerPublicKey,
        sourceSecret: stellarIssuerSecret,
        destination: p.destination,
        amount: p.amount,
        asset: "native" as const, // Or configured asset
        memo: p.memo,
        useFeeBump: true, // Key feature requirement
      }));

      // 3. Submit batch
      const batchResult =
        await highThroughputService.submitBatchPayments(paymentOptions);

      // 4. Update DB status based on results
      for (let i = 0; i < batchResult.results.length; i++) {
        const result = batchResult.results[i];
        const txId = transactionIds[i];

        if (result.success) {
          await transactionModel.updateStatus(
            txId,
            TransactionStatus.Completed,
          );
          await transactionModel.updateMetadata(txId, {
            ...payments[i].metadata,
            stellar: { transactionHash: result.hash },
          });
        } else {
          await transactionModel.updateStatus(txId, TransactionStatus.Failed);
          await transactionModel.updateMetadata(txId, {
            ...payments[i].metadata,
            error: result.error,
          });
        }
      }

      res.json({
        message: "Batch payment processed",
        successful: batchResult.successful,
        failed: batchResult.failed,
        results: batchResult.results,
        totalTimeMs: batchResult.totalTimeMs,
      });
    } catch (err) {
      logger.error("Error executing batch payment:", err);
      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        "Failed to execute batch payment",
        {
          message: "Failed to execute batch payment",
          error: err instanceof Error ? err.message : "Unknown error",
        },
      );
    }
  },
);

router.delete(
  "/compliance/docs/:id",
  requireAdmin,
  logAdminAction("ARCHIVE_COMPLIANCE_DOCUMENT"),
  async (req: Request, res: Response) => {
    try {
      const adminUser = (req as AuthRequest).user;
      const document = await complianceDocumentModel.archive(
        req.params.id,
        adminUser?.id,
      );
      if (!document) {
        throw createError(
          ERROR_CODES.NOT_FOUND,
          "Compliance document not found",
          {
            message: "Compliance document not found",
          },
        );
      }
      res.json(document);
    } catch (error) {
      logger.error("[compliance/docs:archive]", error);
      if ((error as any).statusCode) {
        throw error;
      }
      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        "Failed to archive compliance document",
      );
    }
  },
);

// =========================
// PROVIDER SETTINGS
// =========================

router.get(
  "/provider-settings",
  requireAdmin,
  logAdminAction("GET_PROVIDER_SETTINGS"),
  async (req: Request, res: Response) => {
    try {
      const settings = await providerSettingsService.getAllSettings();
      res.json(settings);
    } catch (error) {
      logger.error("Error fetching provider settings:", error);
      res.status(500).json({ message: "Failed to fetch provider settings" });
    }
  },
);

router.put(
  "/provider-settings/:providerName",
  requireAdmin,
  logAdminAction("UPDATE_PROVIDER_SETTINGS"),
  async (req: Request, res: Response) => {
    try {
      const providerName = req.params.providerName;
      const { failure_threshold, timeout_ms, fallback_order } = req.body;

      const settings = await providerSettingsService.upsertProviderSettings(
        providerName,
        failure_threshold || 3,
        timeout_ms || 5000,
        fallback_order || null,
      );

      // 1. Reset the circuit breaker so the new settings take effect immediately.
      resetCircuitBreakerForProvider(providerName);

      // 2. Invalidate all caches that reference this provider's config across
      //    every cluster instance (L1 + Redis L2 + Pub/Sub broadcast).
      await ProviderConfigCacheInvalidation.invalidateOnConfigModification(
        providerName,
      );

      res.json({
        message: "Provider settings updated successfully",
        settings,
        invalidatedAt: new Date().toISOString(),
      });
    } catch (error) {
      logger.error("Error updating provider settings:", error);
      res.status(500).json({ message: "Failed to update provider settings" });
    }
  },
);

router.post(
  "/provider-maintenance",
  requireAdmin,
  logAdminAction("CREATE_PROVIDER_MAINTENANCE_OUTAGE"),
  async (req: Request, res: Response) => {
    try {
      const adminUser = (req as AuthRequest).user;
      const {
        provider_name,
        providerName,
        starts_at,
        startsAt,
        ends_at,
        endsAt,
        reason,
        fallback_provider,
        fallbackProvider,
        notify_users,
        notifyUsers,
      } = req.body;

      const outage = await providerSettingsService.createMaintenanceOutage({
        providerName: providerName ?? provider_name,
        startsAt: startsAt ?? starts_at,
        endsAt: endsAt ?? ends_at,
        reason: reason ?? null,
        fallbackProvider: fallbackProvider ?? fallback_provider ?? null,
        notifyUsers: notifyUsers ?? notify_users ?? true,
        createdBy: adminUser?.id ?? null,
      });

      res.status(201).json({
        message: "Provider maintenance outage scheduled",
        outage,
      });
    } catch (error) {
      console.error("Error scheduling provider maintenance outage:", error);
      res.status(400).json({
        message:
          error instanceof Error
            ? error.message
            : "Failed to schedule provider maintenance outage",
      });
    }
  },
);

/**
 * =========================
 * DASHBOARD & MONITORING
 * =========================
 */

/**
 * GET /api/admin/dashboard/stats
 * Comprehensive dashboard statistics for CLI/UI
 */
router.get(
  "/dashboard/stats",
  requireAdmin,
  logAdminAction("GET_DASHBOARD_STATS"),
  async (req: Request, res: Response) => {
    try {
      const startTime = Date.now();
      const timestamp = new Date().toISOString();

      // Fetch system health in parallel
      const [
        queueStats,
        databaseHealth,
        redisHealth,
        transactionStats,
        providerHealth,
      ] = await Promise.all([
        getQueueStats().catch((err) => {
          logger.error("[Dashboard] Queue stats error:", err);
          return {
            pending: 0,
            active: 0,
            completed: 0,
            failed: 0,
            total: 0,
          };
        }),
        checkReplicaHealth()
          .then((replicas) => ({
            status: "healthy" as const,
            replicas,
          }))
          .catch((err) => {
            logger.error("[Dashboard] Database health error:", err);
            return { status: "unhealthy" as const, replicas: [] };
          }),
        redisClient
          .ping()
          .then(() => ({ status: "healthy" as const, responseTime: 0 }))
          .catch((err) => {
            logger.error("[Dashboard] Redis health error:", err);
            return { status: "unhealthy" as const, responseTime: undefined };
          }),
        (async () => {
          const stats = await (transactionModel as any).getStatistics(
            new Date(Date.now() - 24 * 60 * 60 * 1000),
            new Date(),
          );
          return {
            totalCount: stats.totalTransactions,
            successRate: stats.successRate,
            totalVolume: stats.totalVolume,
            activeUsers: await (UserModel as any).countActiveUsers(24),
          };
        })().catch((err) => {
          logger.error("[Dashboard] Transaction stats error:", err);
          return {
            totalCount: 0,
            successRate: 0,
            totalVolume: 0,
            activeUsers: 0,
          };
        }),
        (async () => {
          const mobileMoneyService = new MobileMoneyService();
          try {
            return mobileMoneyService.getFailoverStats();
          } catch (err) {
            logger.error("[Dashboard] Provider health error:", err);
            return {};
          }
        })(),
      ]);

      const responseTime = Date.now() - startTime;
      const stellarHealthy = transactionStats.totalCount >= 0; // If we can query, Stellar is ok

      res.json({
        timestamp,
        health: {
          database:
            databaseHealth.status === "healthy" ? "healthy" : "unhealthy",
          redis: redisHealth.status === "healthy" ? "healthy" : "unhealthy",
          stellar: stellarHealthy ? "healthy" : "unhealthy",
          responseTime,
        },
        queue: {
          totalJobs: (queueStats as any).total || 0,
          pendingJobs: (queueStats as any).pending || 0,
          activeJobs: (queueStats as any).active || 0,
          completedJobs: (queueStats as any).completed || 0,
          failedJobs: (queueStats as any).failed || 0,
          dlqSize: (queueStats as any).dlq || 0,
        },
        transactions: {
          totalCount: transactionStats.totalCount,
          successRate: transactionStats.successRate,
          totalVolume: transactionStats.totalVolume,
          activeUsers: transactionStats.activeUsers,
        },
        providers: Object.entries(providerHealth).reduce(
          (acc, [provider, stats]: [string, any]) => {
            acc[provider] = {
              status: stats.isHealthy ? "online" : "offline",
              failureRate: stats.failureRate || 0,
              lastChecked: timestamp,
            };
            return acc;
          },
          {} as Record<string, any>,
        ),
      });
    } catch (error) {
      logger.error("[Dashboard] Failed to fetch stats:", error);
      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        "Failed to fetch dashboard stats",
      );
    }
  },
);

/**
 * GET /api/admin/health
 * Quick health check for monitoring
 */
router.get(
  "/health",
  logAdminAction("GET_HEALTH"),
  async (req: Request, res: Response) => {
    try {
      const startTime = Date.now();

      const [databaseOk, redisOk] = await Promise.all([
        pool
          .query("SELECT 1")
          .then(() => true)
          .catch(() => false),
        redisClient
          .ping()
          .then(() => true)
          .catch(() => false),
      ]);

      const responseTime = Date.now() - startTime;

      res.json({
        database: databaseOk ? "healthy" : "unhealthy",
        redis: redisOk ? "healthy" : "unhealthy",
        stellar: "healthy", // Assume ok unless we detect specific Stellar failures
        responseTime,
      });
    } catch (error) {
      logger.error("[Health] Check failed:", error);
      res.status(503).json({
        database: "unhealthy",
        redis: "unhealthy",
        stellar: "unhealthy",
        responseTime: 0,
      });
    }
  },
);

/**
 * GET /api/admin/queue/stats
 * Queue metrics with detailed breakdown
 */
router.get(
  "/queue/stats",
  requireAdmin,
  logAdminAction("GET_QUEUE_STATS"),
  async (req: Request, res: Response) => {
    try {
      const stats = await getQueueStats();

      res.json({
        totalJobs: (stats as any).total || 0,
        pendingJobs: (stats as any).pending || 0,
        activeJobs: (stats as any).active || 0,
        completedJobs: (stats as any).completed || 0,
        failedJobs: (stats as any).failed || 0,
        dlqSize: (stats as any).dlq || 0,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      logger.error("[Queue] Stats fetch failed:", error);
      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        "Failed to fetch queue stats",
      );
    }
  },
);

import { reconcilePendingTransactions } from "../services/providers/mtnMomo";

/**
 * POST /api/admin/rbac/reload
 * Validate and hot-reload Casbin RBAC policies without restarting the server.
 * Audited in `audit_logs`.
 */
router.post(
  "/rbac/reload",
  requireAdmin,
  logAdminAction("RELOAD_RBAC_POLICY"),
  async (req: Request, res: Response) => {
    const adminId =
      (req as AuthRequest).user?.id ||
      req.jwtUser?.userId ||
      "unknown_admin";
    const ipAddress = req.ip ?? null;
    const userAgent = req.get("user-agent") ?? null;

    try {
      const result = await reloadCasbinPolicies();

      await auditService.logAdminAction({
        adminId,
        action: "RELOAD_RBAC_POLICY",
        resource: "rbac_policy",
        resourceId: null,
        diff: {
          status: "reloaded",
          policyPath: result.policyPath,
          rulesCount: result.rulesCount,
          warnings: result.warnings,
          reloadedAt: result.reloadedAt,
        },
        ipAddress,
        userAgent,
      });

      return res.status(200).json({
        message: "RBAC policies reloaded successfully",
        ...result,
      });
    } catch (error) {
      if (error instanceof CasbinPolicyValidationError) {
        await auditService
          .logAdminAction({
            adminId,
            action: "RELOAD_RBAC_POLICY",
            resource: "rbac_policy",
            resourceId: null,
            diff: {
              status: "rejected",
              errors: error.validation.errors,
            },
            ipAddress,
            userAgent,
          })
          .catch((auditErr) => {
            logger.error(
              { err: auditErr },
              "Failed to audit rejected RBAC policy reload",
            );
          });

        return res.status(400).json({
          error: "Invalid RBAC policy",
          message: error.message,
          validationErrors: error.validation.errors,
        });
      }

      logger.error({ err: error }, "Error reloading Casbin RBAC policies");
      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        "Failed to reload RBAC policies",
      );
    }
  },
);

// POST /api/admin/transactions/reconcile
router.post(
  "/transactions/reconcile",
  requireAdmin,
  logAdminAction("RECONCILE_TRANSACTIONS"),
  async (req: Request, res: Response) => {
    try {
      const dryRun = req.body?.dryRun === true;

      if (dryRun) {
        // Dry-run: fetch pending list without writing any updates.
        const { queryRead } = await import("../config/database.js");
        const result = await queryRead(
          `SELECT
             id,
             reference_number   AS "referenceNumber",
             provider_reference AS "providerReference",
             amount::text       AS amount,
             status,
             created_at         AS "createdAt"
           FROM transactions
           WHERE status = $1
             AND provider ILIKE 'mtn%'
           ORDER BY created_at ASC`,
          [TransactionStatus.Pending],
        );

        return res.json({
          total: result.rows.length,
          updated: 0,
          results: result.rows.map((r: any) => ({
            id: r.id,
            referenceNumber: r.referenceNumber,
            previousStatus: r.status,
            newStatus: null,
            updated: false,
            providerStatus: "not_queried",
          })),
        });
      }

      const report = await reconcilePendingTransactions();
      return res.json(report);
    } catch (err) {
      logger.error({ err }, "Error running transaction reconciliation");
      throw createError(
        ERROR_CODES.INTERNAL_ERROR,
        "Reconciliation failed",
      );
    }
  },
);

export { router as adminRoutes };
