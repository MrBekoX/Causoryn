import { spawn } from "node:child_process";
import { rmSync } from "node:fs";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { CLEAN_FILES, buildCheckCliBundle, createWorkspace, type CheckCliBundle } from "./helpers/check-cli-fixture.js";

/**
 * C4 / SEC-8: a failed stdout write (the reader went away, the disk is full) ends the run
 * with exit code 2 and one `[causoryn] error:` line, never with a stack trace or an
 * unhandled stream error.
 */

let bundle: CheckCliBundle;
const workspaces: string[] = [];

beforeAll(() => {
  bundle = buildCheckCliBundle();
}, 120_000);

afterAll(() => {
  bundle.dispose();
  for (const dir of workspaces.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Outcome {
  readonly status: number | null;
  readonly stderr: string;
}

function runWithClosedStdout(args: readonly string[]): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bundle.entry, "check", ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, CAUSORYN_CONFIG: "" },
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    // The reading end is closed before the child has a report to write.
    child.stdout.destroy();
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stderr }));
  });
}

describe("causoryn check: a stdout that cannot be written", () => {
  it("exits 2 with one error line and no stack trace when the reading end is closed", async () => {
    const root = createWorkspace(CLEAN_FILES);
    workspaces.push(root);
    const outcome = await runWithClosedStdout([root, "--format", "sarif"]);
    expect(outcome.status).toBe(2);
    const errorLines = outcome.stderr.split("\n").filter((line) => line.includes("[causoryn] error:"));
    expect(errorLines).toHaveLength(1);
    expect(outcome.stderr).not.toMatch(/\n\s+at /);
    expect(outcome.stderr).not.toContain("Unhandled");
  }, 120_000);
});
