import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  CLEAN_FILES,
  POLICY_YAML,
  VIOLATING_VIEW,
  buildCheckCliBundle,
  commitAll,
  createWorkspace,
  runCheck,
  writeFiles,
  type CheckCliBundle,
} from "./helpers/check-cli-fixture.js";

/**
 * `causoryn check` trust model (fix round 1): the analysed file set is decided without the
 * working tree's ignore files (SEC-1), tracked sources that were not analysed are named
 * (SEC-2), an explicit --base never falls back to working-tree rules (SEC-6) and an
 * explicit --checks is the strict CI gate (C6).
 */

let bundle: CheckCliBundle;
const workspaces: string[] = [];

function workspace(
  files: Readonly<Record<string, string>> = CLEAN_FILES,
  options: { readonly useGit?: boolean } = {},
): string {
  const root = createWorkspace(files, options);
  workspaces.push(root);
  return root;
}

function head(root: string): string {
  return execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
}

beforeAll(() => {
  bundle = buildCheckCliBundle();
}, 120_000);

afterAll(() => {
  bundle.dispose();
  for (const dir of workspaces.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const LONG = 240_000;

interface JsonReport {
  readonly summary: { readonly findings: number };
  readonly notifications: readonly { readonly code: string; readonly level: string; readonly message: string }[];
  readonly checks: readonly { readonly name: string; readonly status: string }[];
}

function parse(stdout: string): JsonReport {
  return JSON.parse(stdout) as JsonReport;
}

describe("SEC-1: the working tree's ignore files do not decide the analysed file set", () => {
  const evasions: readonly (readonly [string, Readonly<Record<string, string>>])[] = [
    ["root .gitignore", { ".gitignore": "src/ui/\n" }],
    ["nested .gitignore", { "src/ui/.gitignore": "view.ts\n" }],
    ["info/exclude", { ".git/info/exclude": "src/ui/\n" }],
  ];

  for (const [name, extra] of evasions) {
    it(`still reports the violation when a ${name} hides the file`, () => {
      const root = workspace();
      writeFiles(root, { "src/ui/view.ts": VIOLATING_VIEW, ...extra });
      const run = runCheck(bundle, [root, "--format", "json", "--base", "HEAD"]);
      expect(run.status, run.stderr).toBe(1);
      expect(parse(run.stdout).summary.findings).toBe(1);
    }, LONG);
  }
});

describe("SEC-2: tracked source files that were not analysed are named", () => {
  const EVIL = 'import { query } from "../../db/store";\n\nexport const evil = query();\n';

  it("warns by default and names the ignored class, but an ignored directory does not fail the strict gate", () => {
    const root = workspace();
    const base = head(root);
    writeFiles(root, { "src/ui/vendor/evil.ts": EVIL });
    commitAll(root, "add a source file under an ignored directory");

    const lenient = runCheck(bundle, [root, "--format", "json", "--base", base]);
    expect(lenient.status, lenient.stderr).toBe(0);
    const note = parse(lenient.stdout).notifications.find((entry) => entry.code === "tracked-files-not-analysed");
    expect(note?.level).toBe("warning");
    expect(note?.message).toContain("ignored: 1");

    // Round 2: the default ignore list is operator-side, so a committed vendor/ must not break strict mode.
    const strict = runCheck(bundle, [root, "--base", base, "--checks", "architecture", "--format", "json"]);
    expect(strict.status, strict.stderr).toBe(0);
    expect(parse(strict.stdout).notifications.find((entry) => entry.code === "tracked-files-not-analysed")?.message).toContain(
      "ignored: 1",
    );

    // ...and the exit code stays decided by the findings.
    writeFiles(root, { "src/ui/view.ts": VIOLATING_VIEW });
    commitAll(root, "add a real violation next to the ignored file");
    const failing = runCheck(bundle, [root, "--base", base, "--checks", "architecture", "--format", "json"]);
    expect(failing.status, failing.stderr).toBe(1);
  }, LONG);

  it("names a tracked source file above maxFileBytes as too large", () => {
    const root = workspace({ ...CLEAN_FILES, "src/big.ts": `export const big = "${"x".repeat(900)}";\n` });
    const run = runCheck(bundle, [root, "--format", "json", "--base", "HEAD"], {
      env: { CAUSORYN_CONFIG: JSON.stringify({ maxFileBytes: 700 }) },
    });
    expect(run.status, run.stderr).toBe(0);
    const note = parse(run.stdout).notifications.find((entry) => entry.code === "tracked-files-not-analysed");
    expect(note?.message).toContain("too large: 1");
  }, LONG);

  it("still fails the strict gate for a tracked source file that is too large (a change can use that to hide a file)", () => {
    const root = workspace({ ...CLEAN_FILES, "src/big.ts": `export const big = "${"x".repeat(900)}";\n` });
    const run = runCheck(bundle, [root, "--base", "HEAD", "--checks", "architecture"], {
      env: { CAUSORYN_CONFIG: JSON.stringify({ maxFileBytes: 700 }) },
    });
    expect(run.status).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("too large: 1");
  }, LONG);

  it("emits no such notification when every tracked source file was read", () => {
    const root = workspace();
    const run = runCheck(bundle, [root, "--format", "json", "--base", "HEAD"]);
    expect(run.status, run.stderr).toBe(0);
    expect(parse(run.stdout).notifications.map((entry) => entry.code)).not.toContain("tracked-files-not-analysed");
  }, LONG);
});

describe("fix round 2: the analysed set is the committed set", () => {
  function stage(root: string): void {
    execFileSync("git", ["-C", root, "add", "-A"], { stdio: "ignore" });
  }

  it("does not analyse an untracked or merely staged file, reports how many, and analyses it once committed", () => {
    const root = workspace();
    writeFiles(root, { "src/ui/extra.ts": VIOLATING_VIEW });

    const untracked = runCheck(bundle, [root, "--format", "json", "--base", "HEAD"]);
    expect(untracked.status, untracked.stderr).toBe(0);
    const report = parse(untracked.stdout);
    expect(report.summary.findings).toBe(0);
    const note = report.notifications.find((entry) => entry.code === "untracked-files-not-analysed");
    expect(note?.level).toBe("note");
    expect(note?.message).toMatch(/^1 untracked source file\(s\)/);

    stage(root);
    const staged = runCheck(bundle, [root, "--format", "json", "--base", "HEAD"]);
    expect(staged.status, staged.stderr).toBe(0);
    expect(parse(staged.stdout).notifications.map((entry) => entry.code)).toContain("untracked-files-not-analysed");

    commitAll(root, "commit the file");
    const committed = runCheck(bundle, [root, "--format", "json", "--base", "HEAD~1"]);
    expect(committed.status, committed.stderr).toBe(1);
    const after = parse(committed.stdout);
    expect(after.summary.findings).toBe(1);
    expect(after.notifications.map((entry) => entry.code)).not.toContain("untracked-files-not-analysed");
  }, LONG);

  it("still analyses the working-tree content of a tracked file", () => {
    const root = workspace();
    writeFiles(root, { "src/ui/view.ts": VIOLATING_VIEW });
    const run = runCheck(bundle, [root, "--format", "json", "--base", "HEAD"]);
    expect(run.status, run.stderr).toBe(1);
    expect(parse(run.stdout).summary.findings).toBe(1);
  }, LONG);

  it("says nothing about untracked files when there are none", () => {
    const root = workspace();
    const run = runCheck(bundle, [root, "--format", "json", "--base", "HEAD"]);
    expect(parse(run.stdout).notifications.map((entry) => entry.code)).not.toContain("untracked-files-not-analysed");
  }, LONG);

  it("keeps analysing the whole working tree, plus tracked-files-not-compared, outside a git checkout", () => {
    const plain = workspace(CLEAN_FILES, { useGit: false });
    writeFiles(plain, { "src/ui/view.ts": VIOLATING_VIEW });
    const lenient = runCheck(bundle, [plain, "--format", "json"]);
    expect(lenient.status, lenient.stderr).toBe(1);
    const codes = parse(lenient.stdout).notifications.map((entry) => entry.code);
    expect(codes).toContain("tracked-files-not-compared");
    expect(codes).not.toContain("untracked-files-not-analysed");
  }, LONG);

  it("treats a workspace that is a sub-directory of a repository as not comparable (not-compared, strict exit 2)", () => {
    const root = workspace({
      "app/.causoryn/architecture.rules.yaml": POLICY_YAML,
      "app/package.json": CLEAN_FILES["package.json"] as string,
      "app/src/db/store.ts": CLEAN_FILES["src/db/store.ts"] as string,
      "app/src/ui/view.ts": VIOLATING_VIEW,
    });
    const app = path.join(root, "app");
    // Git work needs the workspace to be the repository root, so there is no --base here: the whole
    // working tree is analysed and the tracked files cannot be compared.
    const lenient = runCheck(bundle, [app, "--format", "json"]);
    expect(lenient.status, lenient.stderr).toBe(1);
    const report = parse(lenient.stdout);
    expect(report.notifications.map((entry) => entry.code)).toContain("tracked-files-not-compared");
    expect(report.notifications.map((entry) => entry.code)).not.toContain("untracked-files-not-analysed");
    expect(report.summary.findings).toBe(1);

    const strict = runCheck(bundle, [app, "--checks", "architecture"]);
    expect(strict.status).toBe(2);
    expect(strict.stdout).toBe("");
  }, LONG);
});

describe("C6 and SEC-6: where the rules come from", () => {
  const NO_RULES: Readonly<Record<string, string>> = {
    "package.json": CLEAN_FILES["package.json"] as string,
    "src/db/store.ts": CLEAN_FILES["src/db/store.ts"] as string,
    "src/ui/view.ts": CLEAN_FILES["src/ui/view.ts"] as string,
  };

  function withWorkingTreeRules(): string {
    const root = workspace(NO_RULES);
    writeFiles(root, { ".causoryn/architecture.rules.yaml": POLICY_YAML, "src/ui/view.ts": VIOLATING_VIEW });
    return root;
  }

  it("never falls back to the working-tree rules for an explicit --base (not evaluated, exit 2 when strict)", () => {
    const root = withWorkingTreeRules();
    const lenient = runCheck(bundle, [root, "--base", "HEAD", "--format", "json"]);
    expect(lenient.status, lenient.stderr).toBe(0);
    const report = parse(lenient.stdout);
    expect(report.checks.find((entry) => entry.name === "architecture")?.status).toBe("not_evaluated");
    const note = report.notifications.find((entry) => entry.code === "architecture-rules-missing");
    expect(note?.message).toContain("--base");

    const strict = runCheck(bundle, [root, "--base", "HEAD", "--checks", "architecture"]);
    expect(strict.status).toBe(2);
    expect(strict.stdout).toBe("");
  }, LONG);

  it("still uses the working-tree rules, with a warning, when no --base was given", () => {
    const root = withWorkingTreeRules();
    const run = runCheck(bundle, [root, "--format", "json"]);
    expect(run.status, run.stderr).toBe(1);
    expect(parse(run.stdout).notifications.map((entry) => entry.code)).toContain("rules-untrusted-working-tree");
  }, LONG);

  it("refuses working-tree rules in strict mode (explicit --checks)", () => {
    const root = workspace(CLEAN_FILES, { useGit: false });
    const run = runCheck(bundle, [root, "--checks", "architecture"]);
    expect(run.status).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("working tree");
  }, LONG);

  it("always states where the rules came from", () => {
    const root = workspace();
    const fromHead = parse(runCheck(bundle, [root, "--format", "json"]).stdout);
    expect(fromHead.notifications.find((entry) => entry.code === "rules-source")?.message).toMatch(
      /git ref HEAD \(commit [0-9a-f]{7,12}\)/,
    );
    const fromBranch = parse(runCheck(bundle, [root, "--format", "json", "--base", "main"]).stdout);
    expect(fromBranch.notifications.find((entry) => entry.code === "rules-source")?.message).toMatch(
      /git ref main \(commit [0-9a-f]{7,12}\)/,
    );
    const plain = workspace(CLEAN_FILES, { useGit: false });
    const fromTree = parse(runCheck(bundle, [plain, "--format", "json"]).stdout);
    expect(fromTree.notifications.find((entry) => entry.code === "rules-source")?.message).toContain("working tree");
  }, LONG);
});
