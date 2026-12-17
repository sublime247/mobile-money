import { describe, it, expect } from "@jest/globals";
import path from "path";
import {
  checkRepository,
  findDrift,
  schemaKeys,
} from "../../scripts/checkEnvDrift";

const schema = `
export const env = cleanEnv(process.env, {
  DATABASE_URL: str({ desc: "db" }),
  DB_MAX_CONNECTIONS: num({ default: 30 }),
});
`;

describe("env example drift", () => {
  it("accepts the committed example files", () => {
    expect(checkRepository(path.resolve(__dirname, "../.."))).toEqual({
      missing: [],
      secrets: [],
    });
  });

  it("reads the keys from the schema", () => {
    expect(schemaKeys(schema)).toEqual(["DATABASE_URL", "DB_MAX_CONNECTIONS"]);
  });

  it("flags a new variable that is not in .env.example", () => {
    const result = findDrift(schema, "DATABASE_URL=\n", "DB_MAX_CONNECTIONS=1");
    expect(result.missing).toEqual(["DB_MAX_CONNECTIONS"]);
  });

  it("counts a commented-out entry as documented", () => {
    const example = "DATABASE_URL=\n# DB_MAX_CONNECTIONS=30\n";
    expect(findDrift(schema, example, "").missing).toEqual([]);
  });

  it("flags a real-looking secret by name only", () => {
    // Built at run time so no secret-shaped string is committed.
    const seed = `S${"A".repeat(55)}`;
    const example = `DATABASE_URL=\nDB_MAX_CONNECTIONS=30\nSIGNING_KEY=${seed}\n`;
    expect(findDrift(schema, example, "").secrets).toEqual(["SIGNING_KEY"]);
  });
});
