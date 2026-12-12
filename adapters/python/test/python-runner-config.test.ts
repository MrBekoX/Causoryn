import { mkdtempSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_CONFIG_FILES, readRunnerConfig, runnerConfigFromBuildInputs } from "../src/runner-config.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("readRunnerConfig", () => {
  it("reads a regular file, skips a missing one and reports a symbolic link as unreadable", async () => {
    const root = mkdtempSync(join(tmpdir(), "py-runner-config-"));
    tempDirs.push(root);
    writeFileSync(join(root, "pytest.ini"), "[pytest]\n");
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "real.ini"), "[pytest]\n");
    symlinkSync(join(root, "real.ini"), join(root, "sub", "pytest.ini"));
    const result = await readRunnerConfig(root, ["a.py", "sub/b.py"]);
    expect(result.request.files.map((f) => f.path)).toEqual(["pytest.ini"]);
    expect(result.request.unreadable).toEqual(["sub/pytest.ini"]);
    expect(result.warnings).toHaveLength(1);
  });

  it("runnerConfigFromBuildInputs builds in-memory config without disk I/O and caps at MAX_CONFIG_FILES", () => {
    const inputs: { relativePath: string; content: string }[] = [];
    const sourcePaths: string[] = [];
    for (let i = 0; i < MAX_CONFIG_FILES + 5; i += 1) {
      const dir = `p${String(i).padStart(4, "0")}`;
      inputs.push({ relativePath: `${dir}/pytest.ini`, content: "[pytest]\n" });
      sourcePaths.push(`${dir}/m.py`);
    }
    const result = runnerConfigFromBuildInputs(inputs, sourcePaths);
    expect(result.request.files).toHaveLength(MAX_CONFIG_FILES);
    expect(result.warnings.some((w) => w.includes(String(MAX_CONFIG_FILES)))).toBe(true);
  });
});
