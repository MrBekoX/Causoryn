import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  createCausorynContext,
  deriveTestPlan,
  DeriveTestPlanDataSchema,
  type CausorynContext,
} from "../src/index.js";
import { loadCoverageReports } from "../src/tools/preflight/coverage-input.js";
import {
  canCreateDirectoryLink,
  LCOV_WITH_TEST_IDENTITY,
  makeTempDir,
  removeTempDirs,
  writeSampleWorkspace,
} from "./coverage-wiring-fixtures.js";

/**
 * A report may name the workspace root by the authorized canonical root (as the policy resolves
 * it) or by a configured allow-root spelling that resolves to it (a symlink, a junction or a subst
 * drive). The macOS temp directory is the everyday case: `/var/folders/...` is
 * `/private/var/folders/...`. The link is built explicitly here, so every platform that can create
 * a directory link reproduces it, not only macOS. A Windows 8.3 short name and its long name are
 * not treated as the same spelling (the policy's real path keeps the short form), so they are not
 * covered here.
 */

const FIXED_NOW = "2026-11-24T10:00:00.000Z";
const CHANGE_SET = { changedSymbols: ["OrderService.create"] };
const REPORT = { path: "reports/lcov.info" };

const contexts: CausorynContext[] = [];
afterEach(() => {
  while (contexts.length > 0) contexts.pop()?.close();
  removeTempDirs();
});

/** A workspace that exists once under its real path and once under a link to it; the LINK is authorized. */
function linkedWorkspace(
  leadingRoots: readonly string[] = [],
): { readonly real: string; readonly link: string; readonly context: CausorynContext } {
  const container = makeTempDir("spelling");
  const real = path.join(realpathSync(container), "real-workspace");
  mkdirSync(real);
  writeSampleWorkspace(real);
  const link = path.join(realpathSync(container), "linked-workspace");
  symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");
  const context = createCausorynContext(
    { workspaceId: "default", allowRoots: [...leadingRoots, link], autoIndex: leadingRoots.length === 0 },
    { clock: () => FIXED_NOW },
  );
  contexts.push(context);
  return { real, link, context };
}

function lcovNaming(root: string): string {
  const slashed = root.replaceAll("\\", "/");
  return LCOV_WITH_TEST_IDENTITY.replace("SF:src/order-service.ts", `SF:${slashed}/src/order-service.ts`);
}

describe.skipIf(!canCreateDirectoryLink())("coverage reports naming the workspace root under either spelling", () => {
  it("maps files named under the authorized (linked) root and never echoes it", async () => {
    const { real, link, context } = linkedWorkspace();
    writeFileSync(path.join(real, "reports", "lcov.info"), lcovNaming(link), "utf8");
    const envelope = await deriveTestPlan(context, "req-link", { changeSet: CHANGE_SET, coverageReports: [REPORT] });
    const text = JSON.stringify(envelope);
    for (const spelling of [link, real]) {
      expect(text).not.toContain(spelling);
      expect(text).not.toContain(spelling.replaceAll("\\", "/"));
    }
    const data = DeriveTestPlanDataSchema.parse(envelope.data);
    expect(data.coverage?.observedCandidates).toHaveLength(1);
    expect(data.coverage?.observedCandidates[0]?.source).toEqual({
      reportIndex: 1,
      format: "lcov",
      file: "src/order-service.ts",
    });
  }, 60_000);

  it("maps files named under the resolved real root just the same", async () => {
    const { real, context } = linkedWorkspace();
    writeFileSync(path.join(real, "reports", "lcov.info"), lcovNaming(real), "utf8");
    const envelope = await deriveTestPlan(context, "req-real", { changeSet: CHANGE_SET, coverageReports: [REPORT] });
    const data = DeriveTestPlanDataSchema.parse(envelope.data);
    expect(data.coverage?.observedCandidates).toHaveLength(1);
    expect(JSON.stringify(envelope)).not.toContain(real.replaceAll("\\", "/"));
  }, 60_000);

  it("maps the configured spelling of a root that is not the first allow-root", async () => {
    const first = path.join(realpathSync(makeTempDir("first")), "first-workspace");
    mkdirSync(first);
    const { real, link, context } = linkedWorkspace([first]);
    writeFileSync(path.join(real, "reports", "lcov.info"), lcovNaming(link), "utf8");
    const decision = context.policy.authorizeRoot(link);
    if (!decision.allowed) throw new Error("fixture root must be authorized");
    const loaded = await loadCoverageReports(
      { policy: context.policy, config: { allowRoots: [first, link] } },
      decision.canonicalRoot,
      [REPORT],
    );
    expect(loaded.reports[0]?.files.map((file) => file.path)).toEqual(["src/order-service.ts"]);
    // The other allow-root is a different directory: files named under it stay outside.
    writeFileSync(path.join(real, "reports", "lcov.info"), lcovNaming(first), "utf8");
    const other = await loadCoverageReports(
      { policy: context.policy, config: { allowRoots: [first, link] } },
      decision.canonicalRoot,
      [REPORT],
    );
    expect(other.reports[0]?.files).toEqual([]);
  }, 60_000);

  it("skips an allow-root spelling the parser would reject and keeps mapping the others", async () => {
    const { real, link, context } = linkedWorkspace();
    writeFileSync(path.join(real, "reports", "lcov.info"), lcovNaming(link), "utf8");
    const decision = context.policy.authorizeRoot(link);
    if (!decision.allowed) throw new Error("fixture root must be authorized");
    const canonicalRoot = decision.canonicalRoot;
    // A POSIX name may contain a newline; a stub policy authorizes it as this same root.
    const odd = "odd\nname";
    const policy = {
      checkFile: context.policy.checkFile.bind(context.policy),
      authorizeRoot: (candidate: string) =>
        candidate.includes("\n") ? decision : context.policy.authorizeRoot(candidate),
    };
    const loaded = await loadCoverageReports({ policy, config: { allowRoots: [odd, link] } }, canonicalRoot, [REPORT]);
    expect(loaded.reports[0]?.files.map((file) => file.path)).toEqual(["src/order-service.ts"]);
    writeFileSync(path.join(real, "reports", "lcov.info"), lcovNaming(canonicalRoot), "utf8");
    const canonical = await loadCoverageReports({ policy, config: { allowRoots: [odd] } }, canonicalRoot, [REPORT]);
    expect(canonical.reports[0]?.files.map((file) => file.path)).toEqual(["src/order-service.ts"]);
  }, 60_000);

  it("never adds a configured root that does not resolve to the authorized root", async () => {
    const { real, link, context } = linkedWorkspace();
    const stranger = path.join(realpathSync(makeTempDir("stranger")), "workspace");
    mkdirSync(stranger);
    writeFileSync(path.join(real, "reports", "lcov.info"), lcovNaming(stranger), "utf8");
    const decision = context.policy.authorizeRoot(link);
    if (!decision.allowed) throw new Error("fixture root must be authorized");
    const loaded = await loadCoverageReports(
      { policy: context.policy, config: { allowRoots: [stranger] } },
      decision.canonicalRoot,
      [REPORT],
    );
    expect(loaded.reports.map((report) => report.files)).toEqual([[]]);
    // The same call with the real configuration does map the linked spelling.
    writeFileSync(path.join(real, "reports", "lcov.info"), lcovNaming(link), "utf8");
    const mapped = await loadCoverageReports(
      { policy: context.policy, config: { allowRoots: [link] } },
      decision.canonicalRoot,
      [REPORT],
    );
    expect(mapped.reports[0]?.files.map((file) => file.path)).toEqual(["src/order-service.ts"]);
  }, 60_000);

  it("still ignores a file under neither spelling of the root", async () => {
    const { real, link, context } = linkedWorkspace();
    const sibling = `${path.dirname(link).replaceAll("\\", "/")}/other-workspace`;
    writeFileSync(
      path.join(real, "reports", "lcov.info"),
      LCOV_WITH_TEST_IDENTITY.replace("SF:src/order-service.ts", `SF:${sibling}/src/order-service.ts`),
      "utf8",
    );
    const envelope = await deriveTestPlan(context, "req-other", { changeSet: CHANGE_SET, coverageReports: [REPORT] });
    const data = DeriveTestPlanDataSchema.parse(envelope.data);
    expect(data.coverage?.observedCandidates).toEqual([]);
    expect(JSON.stringify(envelope)).not.toContain("other-workspace");
  }, 60_000);
});
