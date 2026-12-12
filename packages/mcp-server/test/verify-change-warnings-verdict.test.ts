import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { NO_FINDINGS_DISCLAIMER } from "@causoryn/verification";
import { afterEach, describe, expect, it } from "vitest";

import { publishLayerlessSnapshot } from "../../../tests/helpers/layerless-snapshot.js";
import { createCausorynContext } from "../src/index.js";
import {
  capVerifyWarnings,
  MAX_VERIFY_WARNINGS,
  verifyChangeTool,
} from "../src/tools/verify/verify-change.js";
import {
  VerifyChangeDataSchema,
  VerifyChangeInputSchema,
} from "../src/tools/verify/verify-schemas.js";

const FIXED_NOW = "2026-12-11T10:00:00.000Z";
const fixedClock = (): string => FIXED_NOW;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `causoryn-r12-r20-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

const CLEAN_POLICY = `version: 1
rules:
  - id: src-must-not-import-legacy
    type: forbidden-dependency
    severity: error
    from: "**/src/**"
    to: "**/legacy/**"
    edgeKinds: [IMPORTS]
`;

function commitGit(root: string): void {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test Bot",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test Bot",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  for (const args of [["init", "-q"], ["add", "."], ["commit", "-q", "-m", "init"]]) {
    execFileSync("git", ["-C", root, ...args], { shell: false, stdio: "ignore", env });
  }
}

describe("R-12: verifyChangeTool caps envelope.warnings deterministically at 50", () => {
  it("keeps <= 50 warnings verbatim and caps > 50 to 49 + 1 truncation notice while preserving priority warnings", () => {
    expect(MAX_VERIFY_WARNINGS).toBe(50);

    const exact50 = Array.from({ length: 50 }, (_, i) => `warn-${String(i).padStart(3, "0")}`);
    expect(capVerifyWarnings([], exact50)).toHaveLength(50);

    const exact51 = Array.from({ length: 51 }, (_, i) => `warn-${String(i).padStart(3, "0")}`);
    const capped51 = capVerifyWarnings([], exact51);
    expect(capped51).toHaveLength(50);
    expect(capped51[49]).toMatch(/\+2 more warning/);

    const priority = ["stale: snapshot outdated", "trust: untrusted working tree"];
    const projectionA = Array.from({ length: 120 }, (_, i) => `proj-${String(120 - i).padStart(4, "0")}`);
    const projectionB = [...projectionA].reverse();
    const outA = capVerifyWarnings(priority, projectionA);
    const outB = capVerifyWarnings(priority, projectionB);

    expect(outA).toHaveLength(50);
    expect(outA).toEqual(outB);
    expect(outA[0]).toBe(priority[0]);
    expect(outA[1]).toBe(priority[1]);
    expect(outA[49]).toMatch(/\+73 more warning/);
  });

  it("caps envelope.warnings at <= 50 end-to-end when working-tree projection emits > 60 warnings", async () => {
    const root = makeTempDir("many-warnings");
    mkdirSync(path.join(root, "src"), { recursive: true });
    // Generate 65 unresolved imports so projection emits > 60 warnings.
    const imports = Array.from(
      { length: 65 },
      (_, i) => `import { missing${String(i)} } from "./nonexistent-${String(i)}.js";`,
    ).join("\n");
    const uses = Array.from({ length: 65 }, (_, i) => `missing${String(i)}()`).join(" + ");
    writeFileSync(
      path.join(root, "src", "noisy.ts"),
      `${imports}\nexport function run(): unknown { return ${uses}; }\n`,
      "utf8",
    );

    const context = createCausorynContext(
      { workspaceId: "default", allowRoots: [root], autoIndex: true },
      { clock: fixedClock },
    );
    try {
      const latest = context.repository.getLatestPublished("default");
      expect(latest).toBeDefined();

      const envelope = await verifyChangeTool(
        context,
        "req-r12-e2e",
        VerifyChangeInputSchema.parse({
          baseSnapshot: latest!.snapshot.meta.id,
          checks: ["graph-diff"],
        }),
      );
      expect(envelope.warnings.length).toBeLessThanOrEqual(50);
      expect(envelope.warnings.length).toBe(50);
      expect(envelope.warnings[49]).toMatch(/omitted/i);
    } finally {
      context.close();
    }
  }, 60_000);
});

describe("R-20(1): verifyChangeTool verdictNote is consistent with verdict across all 4 verdicts", () => {
  it("sets verdictNote consistent with inconclusive, review_required, blocking_findings, and no_findings", async () => {
    // 1) no_findings (committed clean rules)
    const cleanRoot = makeTempDir("verdict-clean");
    mkdirSync(path.join(cleanRoot, "src"), { recursive: true });
    mkdirSync(path.join(cleanRoot, ".causoryn"), { recursive: true });
    writeFileSync(path.join(cleanRoot, "src", "app.ts"), "export function ok(): number { return 1; }\n", "utf8");
    writeFileSync(path.join(cleanRoot, ".causoryn", "architecture.rules.yaml"), CLEAN_POLICY, "utf8");
    commitGit(cleanRoot);

    const cleanCtx = createCausorynContext(
      { workspaceId: "default", allowRoots: [cleanRoot], autoIndex: true },
      { clock: fixedClock },
    );
    try {
      const baseId = cleanCtx.repository.getLatestPublished("default")!.snapshot.meta.id;
      const cleanEnv = await verifyChangeTool(
        cleanCtx,
        "req-v-clean",
        VerifyChangeInputSchema.parse({
          baseSnapshot: baseId,
          checks: ["architecture", "graph-diff", "test-plan"],
        }),
      );
      const cleanData = VerifyChangeDataSchema.parse(cleanEnv.data);
      expect(cleanData.verdict).toBe("no_findings");
      expect(cleanData.verdictNote).toBe(NO_FINDINGS_DISCLAIMER);

      // 2) inconclusive (layerless base snapshot with contracts requested)
      const layerlessId = publishLayerlessSnapshot(cleanCtx.repository, {
        rootPath: cleanRoot,
        createdAt: FIXED_NOW,
      });
      const incEnv = await verifyChangeTool(
        cleanCtx,
        "req-v-inc",
        VerifyChangeInputSchema.parse({
          baseSnapshot: layerlessId,
          checks: ["architecture", "contracts", "graph-diff", "test-plan"],
        }),
      );
      const incData = VerifyChangeDataSchema.parse(incEnv.data);
      expect(incData.verdict).toBe("inconclusive");
      expect(incData.verdictNote).toMatch(/inconclusive/i);
      expect(incData.verdictNote).toContain("contracts");
      expect(incData.verdictNote).not.toContain("no_findings is NOT a guarantee");
      expect(incData.verdictNote).not.toMatch(/\bpassed\b/i);
      expect(incData.verdictNote).not.toContain("geçti");

      // 3) blocking_findings (introduce forbidden legacy import)
      mkdirSync(path.join(cleanRoot, "src", "legacy"), { recursive: true });
      writeFileSync(path.join(cleanRoot, "src", "legacy", "old.ts"), "export function old(): number { return 0; }\n", "utf8");
      writeFileSync(
        path.join(cleanRoot, "src", "app.ts"),
        'import { old } from "./legacy/old.js";\nexport function ok(): number { return old(); }\n',
        "utf8",
      );
      const blockEnv = await verifyChangeTool(
        cleanCtx,
        "req-v-block",
        VerifyChangeInputSchema.parse({
          baseSnapshot: baseId,
          checks: ["architecture", "graph-diff"],
        }),
      );
      const blockData = VerifyChangeDataSchema.parse(blockEnv.data);
      expect(blockData.verdict).toBe("blocking_findings");
      expect(blockData.verdictNote).toMatch(/blocking/i);
      expect(blockData.verdictNote).not.toContain("no_findings is NOT a guarantee");
      expect(blockData.verdictNote).not.toMatch(/\bpassed\b/i);
      expect(blockData.verdictNote).not.toContain("geçti");
    } finally {
      cleanCtx.close();
    }

    // 4) review_required (untrusted working-tree rules in non-git workspace)
    const reviewRoot = makeTempDir("verdict-review");
    mkdirSync(path.join(reviewRoot, "src"), { recursive: true });
    mkdirSync(path.join(reviewRoot, ".causoryn"), { recursive: true });
    writeFileSync(path.join(reviewRoot, "src", "app.ts"), "export function ok(): number { return 1; }\n", "utf8");
    writeFileSync(path.join(reviewRoot, ".causoryn", "architecture.rules.yaml"), CLEAN_POLICY, "utf8");

    const reviewCtx = createCausorynContext(
      { workspaceId: "default", allowRoots: [reviewRoot], autoIndex: true },
      { clock: fixedClock },
    );
    try {
      const baseId = reviewCtx.repository.getLatestPublished("default")!.snapshot.meta.id;
      const revEnv = await verifyChangeTool(
        reviewCtx,
        "req-v-review",
        VerifyChangeInputSchema.parse({
          baseSnapshot: baseId,
          checks: ["architecture", "graph-diff"],
        }),
      );
      const revData = VerifyChangeDataSchema.parse(revEnv.data);
      expect(revData.verdict).toBe("review_required");
      expect(revData.verdictNote).toMatch(/review_required|review/i);
      expect(revData.verdictNote).not.toContain("no_findings is NOT a guarantee");
      expect(revData.verdictNote).not.toMatch(/\bpassed\b/i);
      expect(revData.verdictNote).not.toContain("geçti");
    } finally {
      reviewCtx.close();
    }
  }, 180_000);
});
