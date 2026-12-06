import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { COVERAGE_LIMITS, MAX_COVERAGE_REPORTS, PreflightError, parseCoverageReport } from "@causoryn/preflight";
import { afterEach, describe, expect, it } from "vitest";

import { CallCancelledError, runWithCallScope } from "../src/call-scope.js";
import { createCausorynContext, CausorynToolError, type CausorynContext } from "../src/index.js";
import { MAX_PATH_LENGTH } from "../src/schemas.js";
import {
  COVERAGE_AGGREGATE_MAX_BYTES,
  COVERAGE_AGGREGATE_MAX_ENTRIES,
  COVERAGE_REPORT_MAX_BYTES,
  CoverageReportsInputSchema,
  ENTRY_LIMIT_MESSAGE_PREFIX,
  loadCoverageReports,
  type CoverageReaderDeps,
} from "../src/tools/preflight/coverage-input.js";
import {
  canCreateDirectoryLink,
  goCoverProfile,
  LCOV_WITH_TEST_IDENTITY,
  LCOV_WITHOUT_TEST_IDENTITY,
  makeTempDir,
  paddedLcov,
  removeTempDirs,
  writeSampleWorkspace,
} from "./coverage-wiring-fixtures.js";

/**
 * WP8 wiring: the server-side reader of coverage reports. Paths are caller input, so every
 * rejection must come from an existing error code and must never echo a path.
 */

const contexts: CausorynContext[] = [];
afterEach(() => {
  while (contexts.length > 0) contexts.pop()?.close();
  removeTempDirs();
});

function workspace(): { readonly root: string; readonly context: CausorynContext } {
  const root = makeTempDir("input");
  writeSampleWorkspace(root);
  const context = createCausorynContext({ workspaceId: "default", allowRoots: [root], autoIndex: false });
  contexts.push(context);
  return { root, context };
}

function canonicalRoot(context: CausorynContext, root: string): string {
  const decision = context.policy.authorizeRoot(root);
  if (!decision.allowed) throw new Error("fixture root must be authorized");
  return decision.canonicalRoot;
}

async function rejection(work: Promise<unknown>): Promise<CausorynToolError> {
  try {
    await work;
  } catch (error) {
    if (error instanceof CausorynToolError) return error;
    throw error;
  }
  throw new Error("expected the call to be rejected");
}

describe("CoverageReportsInputSchema", () => {
  it("accepts 1..MAX_COVERAGE_REPORTS strict {path, format?} entries", () => {
    const entry = { path: "reports/lcov.info" };
    expect(CoverageReportsInputSchema.safeParse([entry]).success).toBe(true);
    expect(CoverageReportsInputSchema.safeParse(Array.from({ length: MAX_COVERAGE_REPORTS }, () => entry)).success).toBe(true);
    expect(CoverageReportsInputSchema.safeParse(Array.from({ length: MAX_COVERAGE_REPORTS + 1 }, () => entry)).success).toBe(false);
    expect(CoverageReportsInputSchema.safeParse([]).success).toBe(false);
    expect(CoverageReportsInputSchema.safeParse([{ path: "" }]).success).toBe(false);
    expect(CoverageReportsInputSchema.safeParse([{ path: "a".repeat(MAX_PATH_LENGTH + 1) }]).success).toBe(false);
    expect(CoverageReportsInputSchema.safeParse([{ path: "a".repeat(MAX_PATH_LENGTH) }]).success).toBe(true);
    expect(CoverageReportsInputSchema.safeParse([{ path: "r.info", extra: 1 }]).success).toBe(false);
    expect(CoverageReportsInputSchema.safeParse([{ path: "r.info", format: "auto" }]).success).toBe(true);
    expect(CoverageReportsInputSchema.safeParse([{ path: "r.info", format: "lcov" }]).success).toBe(true);
    expect(CoverageReportsInputSchema.safeParse([{ path: "r.info", format: "xml" }]).success).toBe(false);
  });
});

describe("limits", () => {
  it("per-report cap is 8 MiB, the aggregate is 16 MiB and the library entry ceiling", () => {
    expect(COVERAGE_REPORT_MAX_BYTES).toBe(8 * 1024 * 1024);
    expect(COVERAGE_AGGREGATE_MAX_BYTES).toBe(16 * 1024 * 1024);
    expect(COVERAGE_AGGREGATE_MAX_ENTRIES).toBe(COVERAGE_LIMITS.maxLineEntries);
    expect(COVERAGE_REPORT_MAX_BYTES).toBeLessThanOrEqual(COVERAGE_LIMITS.maxInputChars);
  });
});

describe("loadCoverageReports - reading", () => {
  it("returns nothing and reads nothing when no report is requested", async () => {
    const { root, context } = workspace();
    const loaded = await loadCoverageReports(context, canonicalRoot(context, root), undefined);
    expect(loaded.reports).toEqual([]);
    expect(loaded.warnings).toEqual([]);
  });

  it("reads and parses reports in the given order, resolving format auto", async () => {
    const { root, context } = workspace();
    writeFileSync(path.join(root, "reports", "a.info"), LCOV_WITH_TEST_IDENTITY, "utf8");
    writeFileSync(path.join(root, "reports", "b.info"), LCOV_WITHOUT_TEST_IDENTITY, "utf8");
    const loaded = await loadCoverageReports(context, canonicalRoot(context, root), [
      { path: "reports/b.info" },
      { path: "reports/a.info", format: "lcov" },
    ]);
    expect(loaded.reports.map((report) => report.format)).toEqual(["lcov", "lcov"]);
    expect(loaded.reports.map((report) => report.testIdentity)).toEqual(["none", "recorded"]);
    expect(loaded.warnings).toEqual([]);
  });

  it("accepts a report of exactly the per-report cap and rejects one byte more with LIMIT_EXCEEDED", async () => {
    const { root, context } = workspace();
    const exact = paddedLcov(COVERAGE_REPORT_MAX_BYTES);
    expect(Buffer.byteLength(exact)).toBeLessThanOrEqual(COVERAGE_REPORT_MAX_BYTES);
    writeFileSync(path.join(root, "reports", "exact.info"), exact, "utf8");
    const loaded = await loadCoverageReports(context, canonicalRoot(context, root), [{ path: "reports/exact.info" }]);
    expect(loaded.reports).toHaveLength(1);

    writeFileSync(path.join(root, "reports", "big.info"), exact + "FNF:0\n".repeat(2), "utf8");
    expect(Buffer.byteLength(exact + "FNF:0\n".repeat(2))).toBeGreaterThan(COVERAGE_REPORT_MAX_BYTES);
    const error = await rejection(
      loadCoverageReports(context, canonicalRoot(context, root), [{ path: "reports/big.info" }]),
    );
    expect(error.code).toBe("LIMIT_EXCEEDED");
    expect(error.message).toContain("report #1");
    expect(error.message).not.toContain("big.info");
  }, 30_000);
});

describe("loadCoverageReports - paths are caller input", () => {
  const SHAPE_REJECTS: readonly string[] = [
    "/etc/passwd",
    "\\windows\\system32\\x.info",
    "C:\\Windows\\x.info",
    "C:x.info",
    "c:/x.info",
    "\\\\server\\share\\x.info",
    "//server/share/x.info",
    "\\\\?\\C:\\x.info",
    "\\\\.\\PhysicalDrive0",
    "reports/a\u0000.info",
  ];

  it.each(SHAPE_REJECTS)("rejects the non-relative path %j with INVALID_ARGUMENT and echoes nothing", async (supplied) => {
    const { root, context } = workspace();
    const canonical = canonicalRoot(context, root);
    const error = await rejection(loadCoverageReports(context, canonical, [{ path: supplied }]));
    expect(error.code).toBe("INVALID_ARGUMENT");
    expect(error.message).toContain("report #1");
    for (const secret of [supplied, root, canonical]) {
      if (secret.length > 0) expect(error.message).not.toContain(secret);
    }
  });

  it("rejects an absolute path even when it points inside the workspace", async () => {
    const { root, context } = workspace();
    writeFileSync(path.join(root, "reports", "in.info"), LCOV_WITHOUT_TEST_IDENTITY, "utf8");
    const canonical = canonicalRoot(context, root);
    const error = await rejection(
      loadCoverageReports(context, canonical, [{ path: path.join(canonical, "reports", "in.info") }]),
    );
    expect(error.code).toBe("INVALID_ARGUMENT");
    expect(error.message).not.toContain(canonical);
  });

  it("denies traversal outside the root with PATH_DENIED", async () => {
    const { root, context } = workspace();
    const sibling = makeTempDir("sibling");
    writeFileSync(path.join(sibling, "outside.info"), LCOV_WITHOUT_TEST_IDENTITY, "utf8");
    const canonical = canonicalRoot(context, root);
    const error = await rejection(
      loadCoverageReports(context, canonical, [{ path: `../${path.basename(sibling)}/outside.info` }]),
    );
    expect(error.code).toBe("PATH_DENIED");
    expect(error.message).not.toContain("outside.info");
    expect(error.message).not.toContain(path.basename(sibling));
    expect(error.message).not.toContain(canonical);
  });

  it("denies a report under an ignored directory (workspace access policy is the authority)", async () => {
    const { root, context } = workspace();
    mkdirSync(path.join(root, "coverage"), { recursive: true });
    writeFileSync(path.join(root, "coverage", "lcov.info"), LCOV_WITHOUT_TEST_IDENTITY, "utf8");
    const error = await rejection(
      loadCoverageReports(context, canonicalRoot(context, root), [{ path: "coverage/lcov.info" }]),
    );
    expect(error.code).toBe("PATH_DENIED");
    expect(error.message).toContain("report #1");
  });

  it("denies Windows alternate data streams and reserved device names through the policy", async () => {
    const { root, context } = workspace();
    writeFileSync(path.join(root, "reports", "lcov.info"), LCOV_WITHOUT_TEST_IDENTITY, "utf8");
    const canonical = canonicalRoot(context, root);
    for (const hostile of ["reports/lcov.info::$DATA", "reports/lcov.info:hidden", "reports/nul", "reports/CON.info"]) {
      const error = await rejection(loadCoverageReports(context, canonical, [{ path: hostile }]));
      expect(error.code).toBe("PATH_DENIED");
      expect(error.message).not.toContain("hidden");
      expect(error.message).not.toContain(canonical);
    }
  });

  it("denies a missing file and a directory with PATH_DENIED and no path in the message", async () => {
    const { root, context } = workspace();
    const canonical = canonicalRoot(context, root);
    for (const missing of ["reports/none.info", "reports", "reports/deep/none.info"]) {
      const error = await rejection(loadCoverageReports(context, canonical, [{ path: missing }]));
      expect(error.code).toBe("PATH_DENIED");
      expect(error.message).not.toContain("none.info");
      expect(error.message).not.toContain(canonical);
    }
  });

  // A directory junction needs no privilege on Windows and a symlink none elsewhere; a host that
  // cannot create one reports this test as skipped instead of passing it without an assertion.
  it.skipIf(!canCreateDirectoryLink())(
    "refuses a path that goes through a symlink or junction component (needs directory link support)",
    async () => {
    const { root, context } = workspace();
    writeFileSync(path.join(root, "reports", "real.info"), LCOV_WITHOUT_TEST_IDENTITY, "utf8");
    symlinkSync(path.join(root, "reports"), path.join(root, "linked"), "junction");
    const error = await rejection(
      loadCoverageReports(context, canonicalRoot(context, root), [{ path: "linked/real.info" }]),
    );
    expect(error.code).toBe("PATH_DENIED");
    expect(error.message).not.toContain("linked");
    },
  );

  it("maps a library parse failure to INVALID_ARGUMENT naming only the report index", async () => {
    const { root, context } = workspace();
    writeFileSync(path.join(root, "reports", "junk.info"), "this is not a coverage report\n", "utf8");
    const canonical = canonicalRoot(context, root);
    const error = await rejection(loadCoverageReports(context, canonical, [{ path: "reports/junk.info" }]));
    expect(error.code).toBe("INVALID_ARGUMENT");
    expect(error.message).toContain("report #1");
    expect(error.message).not.toContain("junk.info");
    expect(error.message).not.toContain(canonical);
  });

  it("rejects a declared format that does not match the content", async () => {
    const { root, context } = workspace();
    writeFileSync(path.join(root, "reports", "a.info"), LCOV_WITHOUT_TEST_IDENTITY, "utf8");
    const error = await rejection(
      loadCoverageReports(context, canonicalRoot(context, root), [{ path: "reports/a.info", format: "jacoco" }]),
    );
    expect(error.code).toBe("INVALID_ARGUMENT");
  });

  it("rejects more than MAX_COVERAGE_REPORTS requests and malformed entries when called directly", async () => {
    const { root, context } = workspace();
    const canonical = canonicalRoot(context, root);
    const tooMany = Array.from({ length: MAX_COVERAGE_REPORTS + 1 }, () => ({ path: "reports/a.info" }));
    expect((await rejection(loadCoverageReports(context, canonical, tooMany))).code).toBe("INVALID_ARGUMENT");
    const bad = [{ path: 7 }] as unknown as readonly { path: string }[];
    expect((await rejection(loadCoverageReports(context, canonical, bad))).code).toBe("INVALID_ARGUMENT");
    expect((await rejection(loadCoverageReports(context, canonical, [{ path: "" }]))).code).toBe("INVALID_ARGUMENT");
    expect((await rejection(loadCoverageReports(context, canonical, []))).code).toBe("INVALID_ARGUMENT");
  });
});

describe("loadCoverageReports - aggregate caps (tightened limits)", () => {
  function writeThree(root: string): void {
    for (const name of ["one", "two", "three"]) {
      writeFileSync(path.join(root, "reports", `${name}.info`), LCOV_WITHOUT_TEST_IDENTITY, "utf8");
    }
  }
  const requests = [
    { path: "reports/one.info" },
    { path: "reports/two.info" },
    { path: "reports/three.info" },
  ];
  const oneReport = Buffer.byteLength(LCOV_WITHOUT_TEST_IDENTITY);

  it("stops at the first report that does not fit the aggregate byte budget, with one fixed warning", async () => {
    const { root, context } = workspace();
    writeThree(root);
    const loaded = await loadCoverageReports(context, canonicalRoot(context, root), requests, {
      reportBytes: oneReport + 10,
      aggregateBytes: oneReport * 2 + 5,
      aggregateEntries: 1_000,
    });
    expect(loaded.reports).toHaveLength(2);
    expect(loaded.warnings).toEqual([
      "coverage reports truncated: the aggregate read limit was reached after 2 of 3 report(s); the rest were not used",
    ]);
  });

  it("stops when the aggregate line-entry budget is exceeded and drops that report", async () => {
    const { root, context } = workspace();
    writeThree(root);
    // each fixture report holds 6 executable line entries (lines 2..7)
    const loaded = await loadCoverageReports(context, canonicalRoot(context, root), requests, {
      reportBytes: 1_000,
      aggregateBytes: 10_000,
      aggregateEntries: 11,
    });
    expect(loaded.reports).toHaveLength(1);
    expect(loaded.warnings).toEqual([
      "coverage reports truncated: the aggregate read limit was reached after 1 of 3 report(s); the rest were not used",
    ]);
  });

  it("keeps everything and warns about nothing when the budgets suffice", async () => {
    const { root, context } = workspace();
    writeThree(root);
    const loaded = await loadCoverageReports(context, canonicalRoot(context, root), requests, {
      reportBytes: 1_000,
      aggregateBytes: oneReport * 3,
      aggregateEntries: 18,
    });
    expect(loaded.reports).toHaveLength(3);
    expect(loaded.warnings).toEqual([]);
  });

  it("a single report above the per-report cap is an error, not a truncation", async () => {
    const { root, context } = workspace();
    writeThree(root);
    const error = await rejection(
      loadCoverageReports(context, canonicalRoot(context, root), requests, {
        reportBytes: oneReport - 1,
        aggregateBytes: oneReport * 10,
        aggregateEntries: 1_000,
      }),
    );
    expect(error.code).toBe("LIMIT_EXCEEDED");
  });

  it("is deterministic: the same call returns the same result", async () => {
    const { root, context } = workspace();
    writeThree(root);
    const limits = { reportBytes: 1_000, aggregateBytes: oneReport * 2 + 5, aggregateEntries: 1_000 };
    const canonical = canonicalRoot(context, root);
    const first = await loadCoverageReports(context, canonical, requests, limits);
    const second = await loadCoverageReports(context, canonical, requests, limits);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });
});

describe("loadCoverageReports - the remaining entry budget bounds every parse", () => {
  type ParseArgs = Parameters<typeof parseCoverageReport>;

  /** Deps whose parser is the real one, recording the line-entry limit each parse was given. */
  function spiedDeps(context: CausorynContext): {
    readonly deps: CoverageReaderDeps;
    readonly limits: number[];
    readonly outcomes: string[];
  } {
    const limits: number[] = [];
    const outcomes: string[] = [];
    const deps: CoverageReaderDeps = {
      policy: context.policy,
      config: context.config,
      parse: (...args: ParseArgs) => {
        limits.push(args[2]?.limits?.maxLineEntries ?? -1);
        try {
          const report = parseCoverageReport(...args);
          outcomes.push("parsed");
          return report;
        } catch (error) {
          outcomes.push(error instanceof PreflightError ? "rejected" : "crashed");
          throw error;
        }
      },
    };
    return { deps, limits, outcomes };
  }

  function writeReports(root: string, names: readonly string[], body: string): readonly { path: string }[] {
    for (const name of names) writeFileSync(path.join(root, "reports", name), body, "utf8");
    return names.map((name) => ({ path: `reports/${name}` }));
  }

  /** Executable line entries of a parsed report, counted like the module does. */
  function entriesIn(text: string, format: "lcov" | "go-coverprofile"): number {
    return parseCoverageReport(text, format).files.reduce((sum, file) => sum + file.lines.length, 0);
  }

  it("gives the first parse the library ceiling and the next one only what is left", async () => {
    const { root, context } = workspace();
    const requests = writeReports(root, ["one.info", "two.info"], LCOV_WITHOUT_TEST_IDENTITY);
    const each = entriesIn(LCOV_WITHOUT_TEST_IDENTITY, "lcov");
    const { deps, limits } = spiedDeps(context);
    const loaded = await loadCoverageReports(deps, canonicalRoot(context, root), requests);
    expect(loaded.reports).toHaveLength(2);
    expect(limits).toEqual([COVERAGE_LIMITS.maxLineEntries, COVERAGE_LIMITS.maxLineEntries - each]);
  });

  it("starts from a tightened aggregate budget and never exceeds the library ceiling", async () => {
    const { root, context } = workspace();
    const requests = writeReports(root, ["one.info", "two.info"], LCOV_WITHOUT_TEST_IDENTITY);
    const each = entriesIn(LCOV_WITHOUT_TEST_IDENTITY, "lcov");
    const tight = spiedDeps(context);
    await loadCoverageReports(tight.deps, canonicalRoot(context, root), requests, { aggregateEntries: 50 });
    expect(tight.limits).toEqual([50, 50 - each]);
    const loose = spiedDeps(context);
    await loadCoverageReports(loose.deps, canonicalRoot(context, root), requests, {
      aggregateEntries: COVERAGE_LIMITS.maxLineEntries * 2,
    });
    expect(loose.limits[0]).toBe(COVERAGE_LIMITS.maxLineEntries);
  });

  it("stops a later report that outgrows the remaining budget, drops it and warns instead of failing", async () => {
    const { root, context } = workspace();
    const requests = writeReports(root, ["one.out", "two.out", "three.out"], goCoverProfile(1));
    const first = entriesIn(goCoverProfile(1), "go-coverprofile");
    expect(first).toBe(10_000);
    const { deps, limits, outcomes } = spiedDeps(context);
    const loaded = await loadCoverageReports(deps, canonicalRoot(context, root), requests, {
      aggregateEntries: first + 5_000,
    });
    expect(loaded.reports).toHaveLength(1);
    expect(loaded.warnings).toEqual([
      "coverage reports truncated: the aggregate read limit was reached after 1 of 3 report(s); the rest were not used",
    ]);
    // the second parse was bounded by what was left and stopped there; the third was never started
    expect(limits).toEqual([first + 5_000, 5_000]);
    expect(outcomes).toEqual(["parsed", "rejected"]);
  });

  it("does not start another parse once the entry budget is spent", async () => {
    const { root, context } = workspace();
    const requests = writeReports(root, ["one.info", "two.info"], LCOV_WITHOUT_TEST_IDENTITY);
    const each = entriesIn(LCOV_WITHOUT_TEST_IDENTITY, "lcov");
    const { deps, limits } = spiedDeps(context);
    const loaded = await loadCoverageReports(deps, canonicalRoot(context, root), requests, { aggregateEntries: each });
    expect(loaded.reports).toHaveLength(1);
    expect(loaded.warnings).toEqual([
      "coverage reports truncated: the aggregate read limit was reached after 1 of 2 report(s); the rest were not used",
    ]);
    expect(limits).toEqual([each]);
  });

  it("keeps the library's entry-limit message that the truncation mapping relies on", () => {
    let message = "";
    try {
      parseCoverageReport(goCoverProfile(1), "go-coverprofile", { limits: { maxLineEntries: 5 } });
    } catch (error) {
      expect(error).toBeInstanceOf(PreflightError);
      message = error instanceof Error ? error.message : "";
    }
    expect(message.startsWith(ENTRY_LIMIT_MESSAGE_PREFIX)).toBe(true);
  });

  it(
    "names the same 399-block Go report twice: the second parse is bounded by what is left and ends in truncation",
    async () => {
      const { root, context } = workspace();
      const requests = writeReports(root, ["g1.out", "g2.out"], goCoverProfile(399));
      const { deps, limits, outcomes } = spiedDeps(context);
      const loaded = await loadCoverageReports(deps, canonicalRoot(context, root), requests);
      expect(loaded.reports).toHaveLength(1);
      expect(loaded.warnings).toEqual([
        "coverage reports truncated: the aggregate read limit was reached after 1 of 2 report(s); the rest were not used",
      ]);
      expect(limits).toEqual([COVERAGE_LIMITS.maxLineEntries, COVERAGE_LIMITS.maxLineEntries - 399 * 10_000]);
      expect(outcomes).toEqual(["parsed", "rejected"]);
    },
    120_000,
  );

  it(
    "keeps a first report over the library ceiling an INVALID_ARGUMENT error",
    async () => {
      const { root, context } = workspace();
      const requests = writeReports(root, ["huge.out"], goCoverProfile(401));
      const { deps, limits } = spiedDeps(context);
      const error = await rejection(loadCoverageReports(deps, canonicalRoot(context, root), requests));
      expect(error.code).toBe("INVALID_ARGUMENT");
      expect(error.message).toContain("report #1");
      expect(error.message).not.toContain("huge.out");
      expect(limits).toEqual([COVERAGE_LIMITS.maxLineEntries]);
    },
    120_000,
  );
});

describe("loadCoverageReports - cancellation at phase boundaries", () => {
  it("stops before reading the next report once the call is aborted", async () => {
    const { root, context } = workspace();
    for (const name of ["one", "two"]) {
      writeFileSync(path.join(root, "reports", `${name}.info`), LCOV_WITHOUT_TEST_IDENTITY, "utf8");
    }
    const controller = new AbortController();
    const checked: string[] = [];
    const policy = {
      checkFile: (...args: Parameters<typeof context.policy.checkFile>) => {
        checked.push(args[1]);
        controller.abort(new Error("host cancelled"));
        return context.policy.checkFile(...args);
      },
      authorizeRoot: (...args: Parameters<typeof context.policy.authorizeRoot>) => context.policy.authorizeRoot(...args),
    };
    const work = runWithCallScope(controller.signal, () =>
      loadCoverageReports({ policy, config: context.config }, canonicalRoot(context, root), [
        { path: "reports/one.info" },
        { path: "reports/two.info" },
      ]),
    );
    await expect(work).rejects.toBeInstanceOf(CallCancelledError);
    expect(checked).not.toContain("reports/two.info");
    expect(checked).toContain("reports/one.info");
  });

  it("does not read anything when the call is already aborted", async () => {
    const { root, context } = workspace();
    writeFileSync(path.join(root, "reports", "one.info"), LCOV_WITHOUT_TEST_IDENTITY, "utf8");
    const controller = new AbortController();
    controller.abort(new Error("host cancelled"));
    let touched = false;
    const policy = {
      checkFile: (...args: Parameters<typeof context.policy.checkFile>) => {
        touched = true;
        return context.policy.checkFile(...args);
      },
      authorizeRoot: (...args: Parameters<typeof context.policy.authorizeRoot>) => context.policy.authorizeRoot(...args),
    };
    await expect(
      runWithCallScope(controller.signal, () =>
        loadCoverageReports({ policy, config: context.config }, canonicalRoot(context, root), [
          { path: "reports/one.info" },
        ]),
      ),
    ).rejects.toBeInstanceOf(CallCancelledError);
    expect(touched).toBe(false);
  });
});
