import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

const SCRIPT_PATH = path.resolve(__dirname, "../../scripts/check-wasm.sh");
const WASM_MAGIC = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
const MAX_WASM_BYTES = 65536;

function createMockWasm(dir: string, filename: string, totalBytes: number): string {
  const filePath = path.join(dir, filename);
  const buf = Buffer.alloc(totalBytes, 0);
  WASM_MAGIC.copy(buf, 0, 0, Math.min(WASM_MAGIC.length, totalBytes));
  fs.writeFileSync(filePath, buf);
  return filePath;
}

function runCheckWasm(targetDir: string) {
  return spawnSync("bash", [SCRIPT_PATH], {
    encoding: "utf8",
    env: {
      ...process.env,
      SKIP_WASM_BUILD: "1",
      WASM_TARGET_DIR: targetDir,
    },
  });
}

describe("scripts/check-wasm.sh", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "check-wasm-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("passes when all .wasm artifacts are within the 65,536-byte budget and prints a summary table", () => {
    createMockWasm(tmpDir, "bridge.wasm", 12345);
    createMockWasm(tmpDir, "exact_limit.wasm", MAX_WASM_BYTES);

    const result = runCheckWasm(tmpDir);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("WASM Binary Size Summary");
    expect(result.stdout).toContain("bridge.wasm");
    expect(result.stdout).toContain("12345");
    expect(result.stdout).toContain("exact_limit.wasm");
    expect(result.stdout).toContain("65536");
    expect(result.stdout).toContain("PASS");
    expect(result.stdout).toContain("All WASM checks passed.");
  });

  it("fails when a mock .wasm artifact exceeds 65,536 bytes", () => {
    createMockWasm(tmpDir, "small_contract.wasm", 4096);
    createMockWasm(tmpDir, "oversized_contract.wasm", MAX_WASM_BYTES + 1);

    const result = runCheckWasm(tmpDir);

    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain("small_contract.wasm");
    expect(result.stdout).toContain("oversized_contract.wasm");
    expect(result.stdout).toContain("65537");
    expect(result.stdout).toContain("FAIL (exceeds 65536 bytes)");
    expect(result.stdout).toContain("One or more WASM checks failed.");
  });

  it("fails when a .wasm file has invalid WASM magic bytes", () => {
    fs.writeFileSync(path.join(tmpDir, "corrupt.wasm"), Buffer.from("not-a-wasm-file"));

    const result = runCheckWasm(tmpDir);

    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain("corrupt.wasm");
    expect(result.stdout).toContain("FAIL (invalid WASM magic bytes)");
  });

  it("fails when no .wasm files exist in the target directory", () => {
    const result = runCheckWasm(tmpDir);

    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain("No WASM files found");
  });
});
