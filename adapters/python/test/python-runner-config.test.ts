import { mkdtempSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readRunnerConfig } from "../src/runner-config.js";

describe("readRunnerConfig", () => {
  it("reads a regular file, skips a missing one and reports a symbolic link as unreadable", async () => {
    const root = mkdtempSync(join(tmpdir(), "py-runner-config-"));
    writeFileSync(join(root, "pytest.ini"), "[pytest]\n");
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "real.ini"), "[pytest]\n");
    symlinkSync(join(root, "real.ini"), join(root, "sub", "pytest.ini"));
    const result = await readRunnerConfig(root, ["a.py", "sub/b.py"]);
    expect(result.request.files.map((f) => f.path)).toEqual(["pytest.ini"]);
    expect(result.request.unreadable).toEqual(["sub/pytest.ini"]);
    expect(result.warnings).toHaveLength(1);
  });
});
