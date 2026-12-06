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
  commitBlobs,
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

  it("warns by default and names the ignored class, but an unchanged ignored directory does not fail the strict gate", () => {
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
    // Round 3: that holds while --base already has the file (an ignored file the change added is a different case).
    const withVendor = head(root);
    writeFiles(root, { "src/db/extra.ts": "export const extra = 1;\n" });
    commitAll(root, "an unrelated change");
    const strict = runCheck(bundle, [root, "--base", withVendor, "--checks", "architecture", "--format", "json"]);
    expect(strict.status, strict.stderr).toBe(0);
    expect(parse(strict.stdout).notifications.find((entry) => entry.code === "tracked-files-not-analysed")?.message).toContain(
      "ignored: 1",
    );

    // ...and the exit code stays decided by the findings.
    writeFiles(root, { "src/ui/view.ts": VIOLATING_VIEW });
    commitAll(root, "add a real violation next to the ignored file");
    const failing = runCheck(bundle, [root, "--base", withVendor, "--checks", "architecture", "--format", "json"]);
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

describe("fix round 3 SR-1: a change cannot hide a tracked source file behind an ignore rule", () => {
  const EVIL = 'import { query } from "../db/store";\n\nexport const evil = query();\n';
  const strictRun = (root: string, base: string, env: Readonly<Record<string, string>> = {}) =>
    runCheck(bundle, [root, "--base", base, "--checks", "architecture", "--format", "json"], { env });

  function changedNote(stdout: string) {
    return parse(stdout).notifications.find((entry) => entry.code === "tracked-files-changed-not-analysed");
  }

  it("fails the strict gate when a commit adds a source file under a default-ignored directory", () => {
    const root = workspace();
    const base = head(root);
    writeFiles(root, { "vendor/evil.ts": EVIL });
    commitAll(root, "hide a new file under vendor/");

    const strict = strictRun(root, base);
    expect(strict.status, strict.stderr).toBe(2);
    expect(strict.stdout).toBe("");
    expect(strict.stderr).toContain("changed since --base: 1");

    // Without the gate the change is named, not hidden.
    const lenient = runCheck(bundle, [root, "--format", "json", "--base", base]);
    expect(lenient.status, lenient.stderr).toBe(0);
    const note = changedNote(lenient.stdout);
    expect(note?.level).toBe("warning");
    expect(note?.message).toMatch(/^1 tracked source file\(s\) that are new or changed since --base/);
  }, LONG);

  it("accepts the same ignored file when it is present and unchanged at --base, and says nothing about a change", () => {
    const root = workspace({ ...CLEAN_FILES, "vendor/evil.ts": EVIL });
    const base = head(root);
    writeFiles(root, { "src/db/extra.ts": "export const extra = 1;\n" });
    commitAll(root, "an unrelated change");

    const strict = strictRun(root, base);
    expect(strict.status, strict.stderr).toBe(0);
    const report = parse(strict.stdout);
    expect(report.notifications.find((entry) => entry.code === "tracked-files-not-analysed")?.message).toContain("ignored: 1");
    expect(report.notifications.map((entry) => entry.code)).not.toContain("tracked-files-changed-not-analysed");
  }, LONG);

  it("fails the strict gate when a commit modifies an ignored file that already exists at --base", () => {
    const root = workspace({ ...CLEAN_FILES, "vendor/evil.ts": EVIL });
    const base = head(root);
    writeFiles(root, { "vendor/evil.ts": `${EVIL}export const more = 1;\n` });
    commitAll(root, "edit the ignored file");

    const strict = strictRun(root, base);
    expect(strict.status, strict.stderr).toBe(2);
    expect(strict.stderr).toContain("changed since --base: 1");
  }, LONG);

  it("fails the strict gate when a commit moves a file into an ignored directory (the path is absent at --base)", () => {
    const root = workspace({ ...CLEAN_FILES, "src/lib/helper.ts": "export const helper = 1;\n" });
    const base = head(root);
    rmSync(path.join(root, "src", "lib", "helper.ts"));
    writeFiles(root, { "vendor/helper.ts": "export const helper = 1;\n" });
    commitAll(root, "move the file into vendor/");

    const strict = strictRun(root, base);
    expect(strict.status, strict.stderr).toBe(2);
    expect(strict.stderr).toContain("changed since --base: 1");
  }, LONG);

  it("fails the strict gate when an operator ignore key covers a file the commit changed", () => {
    const env = { CAUSORYN_CONFIG: JSON.stringify({ extraIgnore: ["generated/"] }) };
    const root = workspace({ ...CLEAN_FILES, "src/generated/api.ts": EVIL });
    const base = head(root);
    const unchanged = strictRun(root, base, env);
    expect(unchanged.status, unchanged.stderr).toBe(0);

    writeFiles(root, { "src/generated/api.ts": `${EVIL}export const more = 1;\n` });
    commitAll(root, "edit a file the config ignores");
    const changed = strictRun(root, base, env);
    expect(changed.status, changed.stderr).toBe(2);
    expect(changed.stderr).toContain("changed since --base: 1");
  }, LONG);

  it("keeps the ignored file a warning without --base (strict cannot tell changed from unchanged there)", () => {
    const root = workspace({ ...CLEAN_FILES, "vendor/evil.ts": EVIL });
    writeFiles(root, { "vendor/evil.ts": `${EVIL}export const more = 1;\n` });
    commitAll(root, "edit the ignored file");
    const run = runCheck(bundle, [root, "--checks", "architecture", "--format", "json"]);
    expect(run.status, run.stderr).toBe(0);
    expect(parse(run.stdout).notifications.map((entry) => entry.code)).not.toContain("tracked-files-changed-not-analysed");
  }, LONG);
});

describe("fix round 3 SR-2: tracked paths that collide are not counted as analysed", () => {
  const FOLDS_CASE = process.platform === "win32" || process.platform === "darwin";
  const lib = (name: string): string => `export const ${name} = 1;\n`;
  const strictRun = (root: string) =>
    runCheck(bundle, [root, "--base", "HEAD~1", "--checks", "architecture", "--format", "json"]);

  it.runIf(FOLDS_CASE)("fails the strict gate for two tracked paths that differ only in case", () => {
    const root = workspace();
    // A case-insensitive file system holds one of them; the commit tracks both (git plumbing).
    writeFiles(root, { "src/ui/Foo.ts": lib("upper") });
    commitBlobs(root, "two tracked paths that differ only in case", [
      { path: "src/ui/Foo.ts", content: lib("upper") },
      { path: "src/ui/foo.ts", content: lib("lower") },
    ]);

    const lenient = runCheck(bundle, [root, "--format", "json", "--base", "HEAD~1"]);
    expect(lenient.status, lenient.stderr).toBe(0);
    const note = parse(lenient.stdout).notifications.find((entry) => entry.code === "tracked-paths-collide");
    expect(note?.level).toBe("warning");
    expect(note?.message).toMatch(/^1 tracked source file\(s\) share a path/);

    const strict = strictRun(root);
    expect(strict.status, strict.stderr).toBe(2);
    expect(strict.stdout).toBe("");
    expect(strict.stderr).toContain("other: 1");
  }, LONG);

  it.skipIf(FOLDS_CASE)("does not treat names that differ only in case as colliding on a case-sensitive file system", () => {
    const root = workspace();
    writeFiles(root, { "src/ui/Foo.ts": lib("upper"), "src/ui/foo.ts": lib("lower") });
    commitBlobs(root, "two tracked paths that differ only in case", [
      { path: "src/ui/Foo.ts", content: lib("upper") },
      { path: "src/ui/foo.ts", content: lib("lower") },
    ]);
    const strict = strictRun(root);
    expect(strict.status, strict.stderr).toBe(0);
    expect(parse(strict.stdout).notifications.map((entry) => entry.code)).not.toContain("tracked-paths-collide");
  }, LONG);

  it("fails the strict gate for an NFC and an NFD spelling of one name on every platform", () => {
    const root = workspace();
    const composed = "src/ui/café.ts";
    const decomposed = "src/ui/café.ts";
    writeFiles(root, { [composed]: lib("composed") });
    commitBlobs(root, "two Unicode spellings of one name", [
      { path: composed, content: lib("composed") },
      { path: decomposed, content: lib("decomposed") },
    ]);
    const lenient = runCheck(bundle, [root, "--format", "json", "--base", "HEAD~1"]);
    expect(lenient.status, lenient.stderr).toBe(0);
    expect(parse(lenient.stdout).notifications.map((entry) => entry.code)).toContain("tracked-paths-collide");
    const strict = strictRun(root);
    expect(strict.status, strict.stderr).toBe(2);
    expect(strict.stderr).toContain("other: 1");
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
