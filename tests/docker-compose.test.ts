/**
 * Structural checks for docker-compose.yml / docker-compose.dev.yml
 * (issue #1997: multi-component local development environment).
 *
 * These parse the compose files with js-yaml and assert on structure only;
 * they do not shell out to the Docker daemon, so they run in any CI
 * environment without Docker installed.
 */
import * as fs from "fs";
import * as path from "path";
import * as yaml from "js-yaml";

interface ComposeService {
  image?: string;
  build?: unknown;
  healthcheck?: { test: unknown };
  depends_on?: Record<string, { condition?: string }> | string[];
  ports?: string[];
  environment?: Record<string, string> | string[];
}

interface ComposeFile {
  services: Record<string, ComposeService>;
  volumes?: Record<string, unknown>;
}

function loadCompose(fileName: string): ComposeFile {
  const filePath = path.join(__dirname, "..", fileName);
  const raw = fs.readFileSync(filePath, "utf8");
  return yaml.load(raw) as ComposeFile;
}

describe("docker-compose.yml", () => {
  const compose = loadCompose("docker-compose.yml");

  it("defines the app, postgres, redis, provider-mock, and stellar services", () => {
    expect(Object.keys(compose.services)).toEqual(
      expect.arrayContaining([
        "app",
        "postgres",
        "redis",
        "provider-mock",
        "stellar",
      ]),
    );
  });

  it("gives every core service (app, postgres, redis, provider-mock, stellar) a healthcheck", () => {
    for (const name of [
      "app",
      "postgres",
      "redis",
      "provider-mock",
      "stellar",
    ]) {
      expect(compose.services[name].healthcheck).toBeDefined();
      expect(compose.services[name].healthcheck?.test).toBeDefined();
    }
  });

  it("makes the app wait for postgres, redis, provider-mock, and stellar to be healthy", () => {
    const dependsOn = compose.services.app.depends_on as Record<
      string,
      { condition?: string }
    >;
    expect(dependsOn.postgres.condition).toBe("service_healthy");
    expect(dependsOn.redis.condition).toBe("service_healthy");
    expect(dependsOn["provider-mock"].condition).toBe("service_healthy");
    expect(dependsOn.stellar.condition).toBe("service_healthy");
  });

  it("exposes the provider-mock server on its configured port", () => {
    expect(compose.services["provider-mock"].ports).toContain("4010:4010");
  });

  it("runs the mock provider server via the repo's existing tsx script", () => {
    const command = (compose.services["provider-mock"] as any).command as
      string[] | string;
    const commandStr = Array.isArray(command) ? command.join(" ") : command;
    expect(commandStr).toContain("scripts/provider-mock-server.ts");
  });

  it("declares a named volume for the provider-mock service's node_modules", () => {
    expect(compose.volumes).toHaveProperty("provider_mock_node_modules");
  });
});

describe("docker-compose.dev.yml", () => {
  const compose = loadCompose("docker-compose.dev.yml");

  it("defines app, db, redis, maildev, stellar, and provider-mock services", () => {
    expect(Object.keys(compose.services)).toEqual(
      expect.arrayContaining([
        "app",
        "db",
        "redis",
        "maildev",
        "stellar",
        "provider-mock",
      ]),
    );
  });

  it("waits for provider-mock to be healthy before starting the app", () => {
    const dependsOn = compose.services.app.depends_on as Record<
      string,
      { condition?: string }
    >;
    expect(dependsOn["provider-mock"].condition).toBe("service_healthy");
  });

  it("gives provider-mock a healthcheck", () => {
    expect(compose.services["provider-mock"].healthcheck).toBeDefined();
  });

  it("starts the app only after every dependency passes its healthcheck", () => {
    const dependsOn = compose.services.app.depends_on as Record<
      string,
      { condition?: string }
    >;
    expect(Object.keys(dependsOn).sort()).toEqual([
      "db",
      "maildev",
      "provider-mock",
      "redis",
      "stellar",
    ]);
    for (const [name, { condition }] of Object.entries(dependsOn)) {
      expect(condition).toBe("service_healthy");
      expect(compose.services[name].healthcheck?.test).toBeDefined();
    }
  });

  it("probes the app without curl, which the alpine image lacks", () => {
    const probe = JSON.stringify(compose.services.app.healthcheck?.test);
    expect(probe).not.toContain("curl");
    expect(probe).toContain("/health");
  });
});

describe("Dockerfile", () => {
  const dockerfile = fs.readFileSync(
    path.join(__dirname, "..", "Dockerfile"),
    "utf8",
  );
  const [, builder, , production] = dockerfile.split(/^FROM /m);

  it("compiles in a builder stage, apart from the production runtime", () => {
    expect(builder).toContain("AS builder");
    expect(builder).toContain("RUN npm run build");
    expect(production).toContain("AS production");
    expect(production).not.toContain("npm ci");
  });

  it("runs the production process as the non-root node user", () => {
    const users = production.match(/^USER .+$/gm) ?? [];
    expect(users).toEqual(["USER node"]);
  });
});

describe(".env.docker", () => {
  it("exists and documents the variables the compose files reference", () => {
    const filePath = path.join(__dirname, "..", ".env.docker");
    expect(fs.existsSync(filePath)).toBe(true);

    const content = fs.readFileSync(filePath, "utf8");
    for (const key of [
      "STELLAR_HORIZON_URL",
      "PROVIDER_MOCK_PORT",
      "MTN_HEALTH_URL",
      "SENTRY_DSN",
    ]) {
      expect(content).toContain(key);
    }
  });
});

describe("Ingestion services Docker hardening & compose config (#2707)", () => {
  const compose = loadCompose("docker-compose.yml");

  it("defines ingest-node and ingest-go services in docker-compose.yml with /healthz healthchecks", () => {
    for (const svc of ["ingest-node", "ingest-go"]) {
      const service = compose.services[svc];
      expect(service).toBeDefined();
      expect(service.build).toMatchObject({
        context: `./${svc}`,
        dockerfile: "Dockerfile",
      });
      const dependsOn = service.depends_on as Record<
        string,
        { condition?: string }
      >;
      expect(dependsOn.redis.condition).toBe("service_healthy");
      expect(service.healthcheck?.test).toBeDefined();
      expect(JSON.stringify(service.healthcheck?.test)).toContain("/healthz");
    }
  });

  it("hardens ingest-node/Dockerfile with multi-stage build, pinned base, non-root UID/GID, and /healthz HEALTHCHECK", () => {
    const dockerfile = fs.readFileSync(
      path.join(__dirname, "..", "ingest-node", "Dockerfile"),
      "utf8",
    );
    const stages = dockerfile.split(/^FROM /m).slice(1);
    expect(stages.length).toBeGreaterThanOrEqual(3);

    const production = stages[stages.length - 1];
    expect(production).toContain("AS production");
    expect(production).not.toMatch(/^node:20-alpine\b/);
    expect(production).toMatch(/^node:\d+\.\d+\.\d+-alpine\d+\.\d+/);
    expect(production).toMatch(/^USER 1001:1001$/m);
    expect(production).toMatch(/^HEALTHCHECK\b/m);
    expect(production).toContain("/healthz");
  });

  it("hardens ingest-go/Dockerfile with multi-stage build, pinned base, non-root UID/GID, and /healthz HEALTHCHECK", () => {
    const dockerfile = fs.readFileSync(
      path.join(__dirname, "..", "ingest-go", "Dockerfile"),
      "utf8",
    );
    const stages = dockerfile.split(/^FROM /m).slice(1);
    expect(stages.length).toBeGreaterThanOrEqual(2);

    const builder = stages[0];
    const production = stages[stages.length - 1];
    expect(builder).toMatch(/^golang:\d+\.\d+\.\d+-alpine\d+\.\d+/);
    expect(production).toContain("AS production");
    expect(production).toMatch(/^alpine:\d+\.\d+\.\d+/);
    expect(production).toMatch(/^USER 1001:1001$/m);
    expect(production).toMatch(/^HEALTHCHECK\b/m);
    expect(production).toContain("/healthz");
  });

  it("excludes .git, test files, and dev/build artifacts in ingest-node/.dockerignore and ingest-go/.dockerignore", () => {
    const nodeIgnore = fs.readFileSync(
      path.join(__dirname, "..", "ingest-node", ".dockerignore"),
      "utf8",
    );
    expect(nodeIgnore).toContain(".git");
    expect(nodeIgnore).toContain("node_modules");
    expect(nodeIgnore).toContain("**/*.test.ts");

    const goIgnore = fs.readFileSync(
      path.join(__dirname, "..", "ingest-go", ".dockerignore"),
      "utf8",
    );
    expect(goIgnore).toContain(".git");
    expect(goIgnore).toContain("*_test.go");
  });
});
