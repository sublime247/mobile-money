import fs from "fs";
import os from "os";
import path from "path";
import express from "express";
import request from "supertest";
import { pool } from "../src/config/database";
import { generateToken } from "../src/auth/jwt";
import {
  DEFAULT_KNOWN_ROLES,
  validateCasbinPolicyContent,
  validateCasbinPolicyFile,
  validateRouteRbacReferences,
} from "../src/config/casbinPolicyValidator";
import {
  CasbinPolicyValidationError,
  authorizeDynamic,
  closeCasbinWatcher,
  initCasbin,
  reloadCasbinPolicies,
} from "../src/middleware/rbac";
import { auditService } from "../src/services/auditService";

let app: express.Express;

describe.skip("RBAC System Tests", () => {
  let adminToken: string;
  let userToken: string;
  let viewerToken: string;
  let adminUserId: string;
  let userUserId: string;
  let viewerUserId: string;

  beforeAll(async () => {
    const mod = await import("../src/index");
    app = mod.default;
    // Setup test database and users
    // Create admin user
    const adminResult = await pool.query(
      `INSERT INTO users (phone_number, kyc_level, role_id) 
       VALUES ('+237111111111', 'full', (SELECT id FROM roles WHERE name = 'admin'))
       RETURNING id, phone_number`,
    );
    adminUserId = adminResult.rows[0].id;
    adminToken = generateToken({
      userId: adminUserId,
      email: "admin@test.com",
      role: "admin",
    });

    // Create regular user
    const userResult = await pool.query(
      `INSERT INTO users (phone_number, kyc_level, role_id) 
       VALUES ('+237222222222', 'basic', (SELECT id FROM roles WHERE name = 'user'))
       RETURNING id, phone_number`,
    );
    userUserId = userResult.rows[0].id;
    userToken = generateToken({
      userId: userUserId,
      email: "user@test.com",
      role: "user",
    });

    // Create viewer user
    const viewerResult = await pool.query(
      `INSERT INTO users (phone_number, kyc_level, role_id) 
       VALUES ('+237333333333', 'unverified', (SELECT id FROM roles WHERE name = 'viewer'))
       RETURNING id, phone_number`,
    );
    viewerUserId = viewerResult.rows[0].id;
    viewerToken = generateToken({
      userId: viewerUserId,
      email: "viewer@test.com",
      role: "viewer",
    });
  });

  afterAll(async () => {
    // Cleanup test data
    await pool.query(
      "DELETE FROM users WHERE phone_number IN ('+237111111111', '+237222222222', '+237333333333')",
    );
    await pool.end();
  });

  describe("Authentication Tests", () => {
    test("Admin can login and get token with role", async () => {
      const response = await request(app)
        .post("/api/auth/login")
        .send({ phone_number: "+237111111111" });

      expect(response.status).toBe(200);
      expect(response.body.token).toBeDefined();
      expect(response.body.user.role).toBe("admin");
    });

    test("User can login and get token with role", async () => {
      const response = await request(app)
        .post("/api/auth/login")
        .send({ phone_number: "+237222222222" });

      expect(response.status).toBe(200);
      expect(response.body.token).toBeDefined();
      expect(response.body.user.role).toBe("user");
    });

    test("Viewer can login and get token with role", async () => {
      const response = await request(app)
        .post("/api/auth/login")
        .send({ phone_number: "+237333333333" });

      expect(response.status).toBe(200);
      expect(response.body.token).toBeDefined();
      expect(response.body.user.role).toBe("viewer");
    });

    test("GET /api/auth/me returns user info with permissions", async () => {
      const response = await request(app)
        .get("/api/auth/me")
        .set("Authorization", `Bearer ${userToken}`);

      expect(response.status).toBe(200);
      expect(response.body.user.role).toBe("user");
      expect(response.body.user.permissions).toContain("read:own");
      expect(response.body.user.permissions).toContain("write:own");
      expect(response.body.user.permissions).toContain("delete:own");
    });
  });

  describe("Permission Tests", () => {
    test("Admin has all permissions", async () => {
      const response = await request(app)
        .get("/api/auth/me")
        .set("Authorization", `Bearer ${adminToken}`);

      expect(response.status).toBe(200);
      expect(response.body.user.permissions).toContain("read:own");
      expect(response.body.user.permissions).toContain("write:own");
      expect(response.body.user.permissions).toContain("delete:own");
      expect(response.body.user.permissions).toContain("read:all");
      expect(response.body.user.permissions).toContain("write:all");
      expect(response.body.user.permissions).toContain("delete:all");
      expect(response.body.user.permissions).toContain("admin:system");
    });

    test("User has own data permissions only", async () => {
      const response = await request(app)
        .get("/api/auth/me")
        .set("Authorization", `Bearer ${userToken}`);

      expect(response.status).toBe(200);
      expect(response.body.user.permissions).toEqual(
        expect.arrayContaining(["read:own", "write:own", "delete:own"]),
      );
      expect(response.body.user.permissions).not.toContain("read:all");
      expect(response.body.user.permissions).not.toContain("admin:system");
    });

    test("Viewer has read-only permissions", async () => {
      const response = await request(app)
        .get("/api/auth/me")
        .set("Authorization", `Bearer ${viewerToken}`);

      expect(response.status).toBe(200);
      expect(response.body.user.permissions).toContain("read:all");
      expect(response.body.user.permissions).not.toContain("write:own");
      expect(response.body.user.permissions).not.toContain("delete:own");
    });
  });

  describe("Access Control Tests", () => {
    test("Unauthorized access returns 401", async () => {
      const response = await request(app).get("/api/auth/me");

      expect(response.status).toBe(401);
      expect(response.body.error).toBe("Access denied");
    });

    test("Invalid token returns 401", async () => {
      const response = await request(app)
        .get("/api/auth/me")
        .set("Authorization", "Bearer invalid-token");

      expect(response.status).toBe(401);
    });

    test("Token verification works", async () => {
      const response = await request(app)
        .post("/api/auth/verify")
        .send({ token: userToken });

      expect(response.status).toBe(200);
      expect(response.body.valid).toBe(true);
      expect(response.body.payload.role).toBe("user");
    });
  });

  describe("Role-based Tests", () => {
    test("Admin role is correctly identified", async () => {
      const response = await request(app)
        .get("/api/auth/me")
        .set("Authorization", `Bearer ${adminToken}`);

      expect(response.status).toBe(200);
      expect(response.body.user.role).toBe("admin");
    });

    test("User role is correctly identified", async () => {
      const response = await request(app)
        .get("/api/auth/me")
        .set("Authorization", `Bearer ${userToken}`);

      expect(response.status).toBe(200);
      expect(response.body.user.role).toBe("user");
    });

    test("Viewer role is correctly identified", async () => {
      const response = await request(app)
        .get("/api/auth/me")
        .set("Authorization", `Bearer ${viewerToken}`);

      expect(response.status).toBe(200);
      expect(response.body.user.role).toBe("viewer");
    });
  });

  describe("JWT Token Tests", () => {
    test("JWT token contains role information", async () => {
      // This is tested indirectly through the /api/auth/me endpoint
      // which decodes the token and returns the role
      const response = await request(app)
        .get("/api/auth/me")
        .set("Authorization", `Bearer ${adminToken}`);

      expect(response.status).toBe(200);
      expect(response.body.user.role).toBe("admin");
    });

    test("Expired token is rejected", async () => {
      // Create an expired token (this would need to be done manually or with a mock)
      // For now, we'll test the token verification endpoint with an invalid format
      const response = await request(app)
        .post("/api/auth/verify")
        .send({ token: "expired.token.format" });

      expect(response.status).toBe(401);
      expect(response.body.valid).toBe(false);
    });
  });
});

describe.skip("RBAC Database Tests", () => {
  test("Roles table exists and has correct data", async () => {
    const result = await pool.query("SELECT * FROM roles ORDER BY name");
    expect(result.rows).toHaveLength(3);
    expect(result.rows.map((r) => r.name)).toEqual(
      expect.arrayContaining(["admin", "user", "viewer"]),
    );
  });

  test("Permissions table exists and has correct data", async () => {
    const result = await pool.query("SELECT * FROM permissions ORDER BY name");
    expect(result.rows.length).toBeGreaterThan(0);
    expect(result.rows.map((r) => r.name)).toEqual(
      expect.arrayContaining([
        "read:own",
        "write:own",
        "delete:own",
        "read:all",
        "write:all",
        "delete:all",
        "admin:system",
      ]),
    );
  });

  test("Role permissions are correctly assigned", async () => {
    const result = await pool.query(`
      SELECT r.name as role_name, p.name as permission_name
      FROM roles r
      JOIN role_permissions rp ON r.id = rp.role_id
      JOIN permissions p ON p.id = rp.permission_id
      ORDER BY r.name, p.name
    `);

    // Admin should have all permissions
    const adminPerms = result.rows.filter((r) => r.role_name === "admin");
    expect(adminPerms.length).toBeGreaterThan(0);

    // User should have own data permissions
    const userPerms = result.rows.filter((r) => r.role_name === "user");
    expect(userPerms.map((p) => p.permission_name)).toEqual(
      expect.arrayContaining(["read:own", "write:own", "delete:own"]),
    );

    // Viewer should have read:all permission
    const viewerPerms = result.rows.filter((r) => r.role_name === "viewer");
    expect(viewerPerms.map((p) => p.permission_name)).toContain("read:all");
  });

  afterAll(async () => {
    await pool.end();
  });
});

describe("Casbin policy validator", () => {
  it("accepts valid policy syntax, comments, grouping rules, and allow/deny rules", () => {
    const content = [
      "# Sample policy",
      "",
      "p, admin, aml_alerts, read",
      "p, admin, aml_alerts, write, allow",
      "p, auditor, aml_alerts, write, deny",
      "g, alice, admin",
    ].join("\n");

    const result = validateCasbinPolicyContent(content);
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
    expect(result.stats.policyRules).toBe(3);
    expect(result.stats.groupingRules).toBe(1);
    expect(result.stats.roles).toEqual(["admin", "alice", "auditor"]);
    expect(result.stats.resources).toEqual(["aml_alerts"]);
  });

  it("rejects malformed rule types, invalid arity, empty fields, invalid effects, and bad regex", () => {
    const content = [
      "x, admin, aml_alerts, read",
      "p, admin, aml_alerts",
      "p, admin, , read",
      "p, admin, aml_alerts, read, maybe",
      "p, admin, aml_alerts, [invalid",
      "g, alice",
      "g, alice, ",
    ].join("\n");

    const result = validateCasbinPolicyContent(content);
    expect(result.valid).toBe(false);
    const codes = result.errors.map((e) => e.code);
    expect(codes).toEqual(
      expect.arrayContaining([
        "INVALID_RULE_TYPE",
        "INVALID_ARITY",
        "EMPTY_FIELD",
        "INVALID_EFFECT",
        "INVALID_ACTION_REGEX",
      ]),
    );
  });

  it("detects conflicting allow/deny rules for the same role, resource, and action", () => {
    const content = [
      "p, auditor, aml_alerts, write, allow",
      "p, auditor, aml_alerts, write, deny",
    ].join("\n");

    const result = validateCasbinPolicyContent(content);
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.code === "CONFLICTING_RULE")).toBe(true);
  });

  it("warns on duplicate identical policy rules", () => {
    const content = [
      "p, admin, aml_alerts, read",
      "p, admin, aml_alerts, read",
    ].join("\n");

    const result = validateCasbinPolicyContent(content);
    expect(result.valid).toBe(true);
    expect(result.warnings).toHaveLength(1);
  });

  it("rejects orphan parent roles and role inheritance cycles", () => {
    const orphanContent = "g, alice, nonexistent_parent\n";
    const orphanResult = validateCasbinPolicyContent(orphanContent);
    expect(orphanResult.valid).toBe(false);
    expect(orphanResult.errors.some((e) => e.code === "ORPHAN_ROLE")).toBe(
      true,
    );

    const strictRoleResult = validateCasbinPolicyContent(
      "p, unknown_role, aml_alerts, read\n",
      { knownRoles: DEFAULT_KNOWN_ROLES, strictOrphanRoles: true },
    );
    expect(strictRoleResult.valid).toBe(false);
    expect(strictRoleResult.errors.some((e) => e.code === "ORPHAN_ROLE")).toBe(
      true,
    );

    const cycleContent = [
      "p, role_a, aml_alerts, read",
      "p, role_b, aml_alerts, read",
      "g, role_a, role_b",
      "g, role_b, role_a",
    ].join("\n");
    const cycleResult = validateCasbinPolicyContent(cycleContent);
    expect(cycleResult.valid).toBe(false);
    expect(cycleResult.errors.some((e) => e.code === "ROLE_CYCLE")).toBe(true);

    const selfCycleResult = validateCasbinPolicyContent("g, role_a, role_a\n");
    expect(selfCycleResult.valid).toBe(false);
    expect(selfCycleResult.errors.some((e) => e.code === "ROLE_CYCLE")).toBe(
      true,
    );
  });

  it("validates the repository casbin_policy.csv and all route RBAC references", () => {
    const policyPath = path.resolve(
      __dirname,
      "../src/config/casbin_policy.csv",
    );
    const routesDir = path.resolve(__dirname, "../src/routes");

    const policyResult = validateCasbinPolicyFile(policyPath, {
      knownRoles: DEFAULT_KNOWN_ROLES,
      strictOrphanRoles: true,
    });
    expect(policyResult.valid).toBe(true);

    const routeResult = validateRouteRbacReferences(routesDir, policyPath);
    expect(routeResult.valid).toBe(true);
    expect(routeResult.undefinedReferences).toEqual([]);
  });

  it("fails route validation when a route references an undefined resource/action", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "casbin-routes-"));
    try {
      const policyPath = path.join(tmpDir, "casbin_policy.csv");
      const routesDir = path.join(tmpDir, "routes");
      fs.mkdirSync(routesDir);
      fs.writeFileSync(policyPath, "p, admin, aml_alerts, read\n");
      fs.writeFileSync(
        path.join(routesDir, "badRoute.ts"),
        [
          'router.get("/bad", authorizeObj("ghost_resource", "delete"));',
          'router.post("/bad2", requirePermission("billing:refund"));',
        ].join("\n"),
      );

      const result = validateRouteRbacReferences(routesDir, policyPath);
      expect(result.valid).toBe(false);
      expect(result.undefinedReferences).toHaveLength(2);
      expect(
        result.undefinedReferences.map((r) => `${r.resource}:${r.action}`),
      ).toEqual(["ghost_resource:delete", "billing:refund"]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Casbin safe hot-reload", () => {
  const modelPath = path.resolve(__dirname, "../src/config/casbin_model.conf");
  const defaultPolicyPath = path.resolve(
    __dirname,
    "../src/config/casbin_policy.csv",
  );
  let tmpDir: string;
  let policyFile: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "casbin-reload-"));
    policyFile = path.join(tmpDir, "casbin_policy.csv");
    fs.writeFileSync(policyFile, "p, auditor, aml_alerts, read\n");
  });

  afterEach(async () => {
    closeCasbinWatcher();
    await initCasbin({
      modelPath,
      policyPath: defaultPolicyPath,
      watch: false,
    });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("reloads valid updated policies without restarting", async () => {
    await initCasbin({ modelPath, policyPath: policyFile, watch: false });

    expect(
      await authorizeDynamic("u1", "auditor", "aml_alerts", "u1", "read"),
    ).toBe(true);
    expect(
      await authorizeDynamic("u1", "auditor", "aml_alerts", "u1", "write"),
    ).toBe(false);

    fs.writeFileSync(
      policyFile,
      ["p, auditor, aml_alerts, read", "p, auditor, aml_alerts, write"].join(
        "\n",
      ),
    );

    const reloadResult = await reloadCasbinPolicies(policyFile);
    expect(reloadResult.reloaded).toBe(true);
    expect(reloadResult.rulesCount).toBe(2);

    expect(
      await authorizeDynamic("u1", "auditor", "aml_alerts", "u1", "write"),
    ).toBe(true);
  });

  it("rejects malformed or conflicting policies and preserves the active enforcer", async () => {
    await initCasbin({ modelPath, policyPath: policyFile, watch: false });

    fs.writeFileSync(
      policyFile,
      [
        "p, auditor, aml_alerts, read, allow",
        "p, auditor, aml_alerts, read, deny",
      ].join("\n"),
    );

    await expect(reloadCasbinPolicies(policyFile)).rejects.toBeInstanceOf(
      CasbinPolicyValidationError,
    );

    // Active enforcer must still enforce the previously loaded valid policy.
    expect(
      await authorizeDynamic("u1", "auditor", "aml_alerts", "u1", "read"),
    ).toBe(true);
    expect(
      await authorizeDynamic("u1", "auditor", "aml_alerts", "u1", "write"),
    ).toBe(false);
  });
});

describe("POST /api/admin/rbac/reload endpoint", () => {
  it("requires admin role, reloads policies, and audits both success and failure", async () => {
    const { adminRoutes } = await import("../src/routes/admin");
    const logSpy = jest
      .spyOn(auditService, "logAdminAction")
      .mockResolvedValue({ id: "audit-1" } as any);

    const buildTestApp = (role: string) => {
      const testApp = express();
      testApp.use(express.json());
      testApp.use((req, _res, next) => {
        (req as any).user = { id: "admin-1", role };
        (req as any).jwtUser = { userId: "admin-1", role };
        next();
      });
      testApp.use("/api/admin", adminRoutes);
      testApp.use(
        (
          err: any,
          _req: express.Request,
          res: express.Response,
          _next: express.NextFunction,
        ) => {
          res.status(err.statusCode ?? 500).json({ error: err.message });
        },
      );
      return testApp;
    };

    try {
      const userRes = await request(buildTestApp("user")).post(
        "/api/admin/rbac/reload",
      );
      expect(userRes.status).toBe(403);
      expect(logSpy).not.toHaveBeenCalled();

      const adminRes = await request(buildTestApp("admin")).post(
        "/api/admin/rbac/reload",
      );
      expect(adminRes.status).toBe(200);
      expect(adminRes.body.reloaded).toBe(true);
      expect(logSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          adminId: "admin-1",
          action: "RELOAD_RBAC_POLICY",
          resource: "rbac_policy",
          diff: expect.objectContaining({ status: "reloaded" }),
        }),
      );

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "casbin-ep-"));
      const badPolicy = path.join(tmpDir, "bad.csv");
      fs.writeFileSync(badPolicy, "invalid, policy, line\n");
      const defaultPolicy = path.resolve(
        __dirname,
        "../src/config/casbin_policy.csv",
      );
      const modelPath = path.resolve(
        __dirname,
        "../src/config/casbin_model.conf",
      );

      try {
        await initCasbin({
          modelPath,
          policyPath: badPolicy,
          watch: false,
        }).catch(() => undefined);
        const reloadSpy = jest
          .spyOn(await import("../src/middleware/rbac"), "reloadCasbinPolicies")
          .mockRejectedValueOnce(
            new CasbinPolicyValidationError("Invalid policy", {
              valid: false,
              errors: [
                {
                  line: 1,
                  code: "INVALID_RULE_TYPE",
                  message: 'Line 1: unknown rule type "invalid"',
                },
              ],
              warnings: [],
              rules: [],
              stats: {
                policyRules: 0,
                groupingRules: 0,
                roles: [],
                resources: [],
              },
            }),
          );

        const badRes = await request(buildTestApp("admin")).post(
          "/api/admin/rbac/reload",
        );
        expect(badRes.status).toBe(400);
        expect(badRes.body.validationErrors).toHaveLength(1);
        expect(logSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            action: "RELOAD_RBAC_POLICY",
            resource: "rbac_policy",
            diff: expect.objectContaining({ status: "rejected" }),
          }),
        );
        reloadSpy.mockRestore();
      } finally {
        await initCasbin({
          modelPath,
          policyPath: defaultPolicy,
          watch: false,
        });
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    } finally {
      logSpy.mockRestore();
      closeCasbinWatcher();
    }
  });
});
