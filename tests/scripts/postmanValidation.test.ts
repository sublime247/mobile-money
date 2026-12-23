import fs from "fs";
import os from "os";
import path from "path";
import { validatePostmanCollections } from "../../scripts/validatePostman";

function writeFixtureDir(
  files: Record<string, string>,
): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "postman-validate-"));
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content, "utf-8");
  }
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const ENV_FILE_NAME = "mobile_money.postman_environment.json";

describe("validatePostmanCollections", () => {
  it("passes against the real repo postman/ directory", () => {
    const result = validatePostmanCollections();
    expect(result.issues).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.checkedFiles.length).toBeGreaterThan(1);
  });

  it("passes when every referenced variable is defined in the shared environment file", () => {
    const { dir, cleanup } = writeFixtureDir({
      [ENV_FILE_NAME]: JSON.stringify({
        values: [{ key: "base_url", value: "http://localhost:3000", enabled: true }],
      }),
      "ok.postman_collection.json": JSON.stringify({
        info: { name: "ok" },
        item: [{ request: { url: "{{base_url}}/health" } }],
      }),
    });
    try {
      const result = validatePostmanCollections({ postmanDir: dir });
      expect(result.ok).toBe(true);
      expect(result.issues).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it("passes when a variable is defined in the collection's own variable array instead of the shared environment", () => {
    const { dir, cleanup } = writeFixtureDir({
      [ENV_FILE_NAME]: JSON.stringify({ values: [] }),
      "self-contained.postman_collection.json": JSON.stringify({
        info: { name: "self-contained" },
        variable: [{ key: "jwt_token", value: "" }],
        item: [
          {
            request: {
              url: "{{base_url}}/x",
              header: [{ value: "Bearer {{jwt_token}}" }],
            },
          },
        ],
      }),
    });
    try {
      const result = validatePostmanCollections({ postmanDir: dir });
      // base_url is still undefined anywhere, so this must fail on that one.
      expect(
        result.issues.some((i) => i.message.includes("base_url")),
      ).toBe(true);
      expect(
        result.issues.some((i) => i.message.includes("jwt_token")),
      ).toBe(false);
    } finally {
      cleanup();
    }
  });

  it("flags a collection referencing a variable defined nowhere", () => {
    const { dir, cleanup } = writeFixtureDir({
      [ENV_FILE_NAME]: JSON.stringify({
        values: [{ key: "base_url", value: "x", enabled: true }],
      }),
      "broken.postman_collection.json": JSON.stringify({
        info: { name: "broken" },
        item: [
          {
            request: {
              url: "{{base_url}}/x",
              header: [{ value: "Bearer {{missing_token}}" }],
            },
          },
        ],
      }),
    });
    try {
      const result = validatePostmanCollections({ postmanDir: dir });
      expect(result.ok).toBe(false);
      expect(
        result.issues.some((i) => i.message.includes("missing_token")),
      ).toBe(true);
    } finally {
      cleanup();
    }
  });

  it("flags a collection file that is not valid JSON", () => {
    const { dir, cleanup } = writeFixtureDir({
      [ENV_FILE_NAME]: JSON.stringify({ values: [] }),
      "corrupt.postman_collection.json": "{not valid json",
    });
    try {
      const result = validatePostmanCollections({ postmanDir: dir });
      expect(result.ok).toBe(false);
      expect(
        result.issues.some((i) => i.message.includes("Invalid JSON")),
      ).toBe(true);
    } finally {
      cleanup();
    }
  });

  it("flags a missing or unparsable shared environment file", () => {
    const { dir, cleanup } = writeFixtureDir({
      "only.postman_collection.json": JSON.stringify({
        info: { name: "only" },
        item: [],
      }),
    });
    try {
      const result = validatePostmanCollections({ postmanDir: dir });
      expect(result.ok).toBe(false);
      expect(
        result.issues.some((i) => i.file.endsWith(ENV_FILE_NAME)),
      ).toBe(true);
    } finally {
      cleanup();
    }
  });

  it("ignores Postman's own dynamic variables like {{$guid}}", () => {
    const { dir, cleanup } = writeFixtureDir({
      [ENV_FILE_NAME]: JSON.stringify({
        values: [{ key: "base_url", value: "x", enabled: true }],
      }),
      "dynamic.postman_collection.json": JSON.stringify({
        info: { name: "dynamic" },
        item: [
          {
            request: {
              url: "{{base_url}}/x?nonce={{$guid}}",
            },
          },
        ],
      }),
    });
    try {
      const result = validatePostmanCollections({ postmanDir: dir });
      expect(result.ok).toBe(true);
    } finally {
      cleanup();
    }
  });

  it("ignores a disabled environment variable when checking for missing definitions", () => {
    const { dir, cleanup } = writeFixtureDir({
      [ENV_FILE_NAME]: JSON.stringify({
        values: [{ key: "base_url", value: "x", enabled: false }],
      }),
      "uses-disabled.postman_collection.json": JSON.stringify({
        info: { name: "uses-disabled" },
        item: [{ request: { url: "{{base_url}}/x" } }],
      }),
    });
    try {
      const result = validatePostmanCollections({ postmanDir: dir });
      expect(result.issues.some((i) => i.message.includes("base_url"))).toBe(
        true,
      );
    } finally {
      cleanup();
    }
  });

  it("skips a non-collection JSON file (no info block) without flagging it", () => {
    const { dir, cleanup } = writeFixtureDir({
      [ENV_FILE_NAME]: JSON.stringify({
        values: [{ key: "base_url", value: "x", enabled: true }],
      }),
      "not-a-collection.json": JSON.stringify({ some: "other shape" }),
    });
    try {
      const result = validatePostmanCollections({ postmanDir: dir });
      expect(result.ok).toBe(true);
    } finally {
      cleanup();
    }
  });
});
