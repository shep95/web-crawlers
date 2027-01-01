import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PYTHON, runBw } from "../src/bw.js";

const hasPython = spawnSync(PYTHON, ["--version"]).status === 0;

describe.skipIf(!hasPython)("bw crawler", () => {
  it("runs through omnispider and keeps capture off until allowed", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "bw-"));
    try {
      expect(await runBw(["demo"], { cwd, stdio: "ignore" })).toBe(0);
      expect(await runBw(["init", "tester"], { cwd, stdio: "ignore" })).toBe(0);
      expect(existsSync(join(cwd, "scope.json"))).toBe(true);
      expect(await runBw(["scan", "wifi"], { cwd, stdio: "ignore" })).not.toBe(0);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 30_000);
});
