import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  BASE_FILES,
  SERVICE_PATH,
  SERVICE_TS,
  SPEC_BREAKING,
  SPEC_PATH,
  SPEC_SAFE,
  commitAll,
  git,
  makeRoot,
  openApi,
  openApiFor,
  openContext,
  latestSnapshotId,
  registerFixtureCleanup,
  setup,
  verifyContracts,
  writeFile,
} from "./support/verify-contracts-fixture.js";

/**
 * The hostile and the awkward cases of the contracts check, end to end through the
 * real tool. Each test builds a real git repository, indexes it, edits the working tree and verifies.
 */

registerFixtureCleanup();

const CONTROL_OR_SEPARATOR = /[\p{Cc}\u2028\u2029]/u;

/* A change committed after the base snapshot lives in verify-contracts-ref-base.test.ts. */

/* ------------------------------------------------------------------ */
/* Two changed specs that share a route                               */
/* ------------------------------------------------------------------ */

describe("two changed specs that define the same routes", () => {
  const V1 = "specs/v1.yaml";
  const V2 = "specs/v2.yaml";
  const files = { [SERVICE_PATH]: SERVICE_TS, [V1]: openApi({ title: "V1" }), [V2]: openApi({ title: "V2" }) };

  it("a breaking change in the later spec is reported although the earlier one changed harmlessly", async () => {
    const fixture = setup("sec1-later", files);
    writeFile(fixture.root, V1, openApi({ title: "V1 (reworded)" }));
    writeFile(fixture.root, V2, SPEC_BREAKING.replace("Orders Public API", "V2"));

    const { data } = await verifyContracts(fixture);

    expect(data.checks.contracts.status).toBe("evaluated");
    expect(data.contractDrift.map((entry) => entry.compatibility)).toContain("breaking_candidate");
    expect(data.verdict).toBe("blocking_findings");
  }, 120_000);

  it("a breaking change in the earlier spec is reported although the later one changed harmlessly", async () => {
    const fixture = setup("sec1-earlier", files);
    writeFile(fixture.root, V1, SPEC_BREAKING.replace("Orders Public API", "V1"));
    writeFile(fixture.root, V2, openApi({ title: "V2 (reworded)" }));

    const { data } = await verifyContracts(fixture);

    expect(data.contractDrift.map((entry) => entry.compatibility)).toContain("breaking_candidate");
    expect(data.verdict).toBe("blocking_findings");
  }, 120_000);

  it("when both break, both are reported (one record family per spec file)", async () => {
    const fixture = setup("sec1-both", files);
    writeFile(fixture.root, V1, SPEC_BREAKING.replace("Orders Public API", "V1"));
    writeFile(fixture.root, V2, SPEC_BREAKING.replace("Orders Public API", "V2"));

    const { data } = await verifyContracts(fixture);

    // Two operations (createOrder, getOrder) read the broken Order schema in EACH of the two files.
    const breaking = data.contractDrift.filter((entry) => entry.compatibility === "breaking_candidate");
    expect(new Set(breaking.map((entry) => entry.contractId)).size).toBe(4);
  }, 120_000);
});

/* ------------------------------------------------------------------ */
/* The byte budget charges every spec that was read                   */
/* ------------------------------------------------------------------ */

describe("the spec text budget", () => {
  /** ~1 MB that fails to parse fast (an unclosed flow mapping followed by a long comment). */
  const junkSpec = (): string => `openapi: 3.1.0\ninfo: {\n${`# ${"a".repeat(78)}\n`.repeat(12_300)}`;

  it("parse-failed specs are charged too, and the specs after the cap are never read", async () => {
    // 9 specs of ~1 MB each in the working tree (all fail to parse) and two more that the commit does not
    // track: a spec that is READ would show before-unavailable, a spec that is skipped by the cap shows over-cap.
    const root = makeRoot("sec2-budget");
    const files: Record<string, string> = { [SERVICE_PATH]: SERVICE_TS };
    for (let index = 0; index < 9; index += 1) files[`specs/big${String(index)}.yaml`] = openApiFor(`big${String(index)}`);
    for (const [relativePath, text] of Object.entries(files)) writeFile(root, relativePath, text);
    git(root, ["init", "-q"]);
    commitAll(root);
    for (const trap of [1, 2]) writeFile(root, `specs/zz-trap-${String(trap)}.yaml`, openApiFor(`trap${String(trap)}`));
    const context = openContext(root);
    const fixture = { root, context, baseSnapshotId: latestSnapshotId(context) };
    for (let index = 0; index < 9; index += 1) writeFile(root, `specs/big${String(index)}.yaml`, junkSpec());
    for (const trap of [1, 2]) {
      writeFile(root, `specs/zz-trap-${String(trap)}.yaml`, openApiFor(`trap${String(trap)}`, { title: "edited" }));
    }

    const { data } = await verifyContracts(fixture, { envelopeStatus: "any" });

    const specs = data.checks.contracts.specs ?? [];
    expect(specs.map((entry) => entry.relativePath)).toEqual([
      ...Array.from({ length: 9 }, (_, index) => `specs/big${String(index)}.yaml`),
      "specs/zz-trap-1.yaml",
      "specs/zz-trap-2.yaml",
    ]);
    expect(specs.slice(0, 8).map((entry) => entry.reason)).toEqual(Array(8).fill("parse-failed"));
    // The 9th spec was read (it pushed the run over the budget) and is not classified; the rest were not read.
    expect(specs.slice(8).map((entry) => entry.reason)).toEqual(["over-cap", "over-cap", "over-cap"]);
    expect(data.checks.contracts.status).toBe("partial");
    expect(data.verdict).toBe("review_required");
    expect(data.checks.contracts.limitations.join("\n")).toMatch(/bounded to 25 changed files and 8 MiB/);
  }, 240_000);
});

/* ------------------------------------------------------------------ */
/* Specs the index could not read                                     */
/* ------------------------------------------------------------------ */

describe("contract index failures of the working tree", () => {
  /** A valid OpenAPI document over the parser's 1 MiB limit (the index reports contracts/limit-exceeded). */
  const oversized = (version: string): string =>
    openApiFor("huge").replace("version: 1.0.0", `version: ${version}\n  description: ${"a".repeat(1_100_000)}`);

  it("a changed spec over the index's per-file size makes the check partial; no path or message in the text", async () => {
    const fixture = setup("sec3-oversize", { ...BASE_FILES, "specs/huge.yaml": oversized("1.0.0") });
    writeFile(fixture.root, "specs/huge.yaml", oversized("1.0.1"));

    const { data } = await verifyContracts(fixture, { envelopeStatus: "partial" });

    expect(data.checks.contracts.status).toBe("partial");
    expect(data.incompleteChecks).toEqual(["contracts"]);
    expect(data.verdict).toBe("review_required");
    const limitations = data.checks.contracts.limitations.join("\n");
    expect(limitations).toMatch(/contracts\/limit-exceeded/);
    expect(limitations).toMatch(/1 spec file\(s\)/);
    expect(limitations).not.toContain("huge.yaml");
    expect(limitations).not.toMatch(/specs\//);
  }, 180_000);

  it("an unchanged oversized spec does not make every run partial", async () => {
    const fixture = setup("sec3-unchanged", { ...BASE_FILES, "specs/huge.yaml": oversized("1.0.0") });
    writeFile(fixture.root, SPEC_PATH, SPEC_SAFE);

    const { data } = await verifyContracts(fixture, { envelopeStatus: "partial" });

    expect(data.checks.contracts.status).toBe("evaluated");
    expect(data.checks.contracts.limitations.join("\n")).not.toMatch(/limit-exceeded/);
    expect(data.checks.contracts.specs?.map((entry) => entry.relativePath)).toEqual([SPEC_PATH]);
  }, 180_000);

  it("a file name that contains the truncation code does not fake the truncation gap", async () => {
    const trickyPath = "specs/contracts/index-truncated.yaml";
    const fixture = setup("sec5-name", { ...BASE_FILES, [trickyPath]: openApiFor("tricky") });
    writeFile(fixture.root, trickyPath, "openapi: 3.1.0\ninfo: [ broken\npaths: { unclosed\n");

    const { data } = await verifyContracts(fixture, { envelopeStatus: "any" });

    expect(data.checks.contracts.status).toBe("partial");
    expect(data.checks.contracts.specs).toEqual([
      { relativePath: trickyPath, change: "modified", classification: "unclassified", reason: "parse-failed" },
    ]);
    const limitations = data.checks.contracts.limitations.join("\n");
    expect(limitations).not.toMatch(/hit its caps/);
    expect(limitations).not.toContain("index-truncated");
  }, 120_000);
});

/* ------------------------------------------------------------------ */
/* The base inventory is read on demand                               */
/* ------------------------------------------------------------------ */

describe("the base inventory (files table) is read only when a contracts/* path diagnostic needs it", () => {
  it("a run with no contracts/* diagnostic never reads the files table", async () => {
    const fixture = setup("sec23-no-diagnostic", BASE_FILES);
    const listFiles = vi.spyOn(fixture.context.repository, "listFiles");
    writeFile(fixture.root, SPEC_PATH, SPEC_SAFE);

    const { data } = await verifyContracts(fixture);

    expect(data.checks.contracts.status).toBe("evaluated");
    expect(listFiles).not.toHaveBeenCalled();
  }, 120_000);

  it("a run with a changed spec that failed to parse reads it exactly once", async () => {
    const brokenPath = "specs/broken.yaml";
    const fixture = setup("sec23-diagnostic", { ...BASE_FILES, [brokenPath]: openApiFor("broken") });
    const listFiles = vi.spyOn(fixture.context.repository, "listFiles");
    writeFile(fixture.root, brokenPath, "openapi: 3.1.0\ninfo: [ broken\npaths: { unclosed\n");

    const { data } = await verifyContracts(fixture, { envelopeStatus: "any" });

    expect(data.checks.contracts.status).toBe("partial");
    expect(listFiles).toHaveBeenCalledTimes(1);
  }, 120_000);
});

/* ------------------------------------------------------------------ */
/* Untrusted identity text                                            */
/* ------------------------------------------------------------------ */

describe("names that come from a spec are printable and bounded", () => {
  it("control and line-separator characters in a contract name become U+FFFD in every output string", async () => {
    const named = (text: string): string => text.replace("operationId: createOrder", 'operationId: "create\\u2028Order\\u0085"');
    const fixture = setup("sec4-control", { [SPEC_PATH]: named(openApi()), [SERVICE_PATH]: SERVICE_TS });
    writeFile(fixture.root, SPEC_PATH, named(SPEC_BREAKING));

    const { envelope, data } = await verifyContracts(fixture);

    expect(data.contractDrift.length).toBeGreaterThan(0);
    expect(CONTROL_OR_SEPARATOR.test(JSON.stringify(data))).toBe(false);
    expect(CONTROL_OR_SEPARATOR.test(JSON.stringify(envelope.warnings))).toBe(false);
    expect(JSON.stringify(data)).toContain("create\uFFFDOrder\uFFFD");
  }, 120_000);

  it("a contract name over 512 characters is skipped and reported as a coverage gap, never output", async () => {
    const longName = "x".repeat(600);
    const named = (text: string): string => text.replace("operationId: createOrder", `operationId: ${longName}`);
    const fixture = setup("sec4-long", { [SPEC_PATH]: named(openApi()), [SERVICE_PATH]: SERVICE_TS });
    writeFile(fixture.root, SPEC_PATH, named(SPEC_BREAKING));

    const { envelope, data } = await verifyContracts(fixture, { envelopeStatus: "any" });

    expect(JSON.stringify(envelope)).not.toContain(longName);
    expect(data.checks.contracts.status).toBe("partial");
    expect(data.checks.contracts.limitations.join("\n")).toMatch(/1 contract name\(s\) over 512 characters were skipped/);
    // The other operation of the same spec is still compared.
    expect(data.contractDrift.length).toBeGreaterThan(0);
    expect(data.contractDrift.every((entry) => entry.name.length <= 512)).toBe(true);
  }, 120_000);

  it("more than 100 drift records are cut in the output; the verdict is computed from all of them", async () => {
    const operations = Array.from({ length: 120 }, (_, index) =>
      `  /r${String(index)}:\n    get:\n      operationId: op${String(index)}\n      responses:\n        "200":\n          description: ok\n`,
    ).join("");
    const manyOps = `openapi: 3.1.0\ninfo:\n  title: Many\n  version: 1.0.0\npaths:\n${operations}`;
    const fixture = setup("sec4-many", { "specs/many.yaml": manyOps, [SERVICE_PATH]: SERVICE_TS });
    rmSync(path.join(fixture.root, "specs", "many.yaml"));

    const { data } = await verifyContracts(fixture);

    expect(data.contractDrift).toHaveLength(100);
    expect(data.checks.contracts.drift).toHaveLength(100);
    expect(data.checks.contracts.limitations.join("\n")).toMatch(/drift list truncated to 100 of 120/);
    expect(data.verdict).not.toBe("no_findings");
    expect(JSON.stringify(data.verdictRationale)).toContain("120");
  }, 180_000);
});

/* ------------------------------------------------------------------ */
/* The working-tree side of a changed spec is refused                 */
/* ------------------------------------------------------------------ */

describe("a working-tree spec that cannot be read is after-unavailable", () => {
  it("a spec that grew past maxFileBytes is unclassified, never 'removed' and never drift", async () => {
    const fixture = setup("c2-oversize", BASE_FILES);
    writeFile(fixture.root, SPEC_PATH, `${openApi()}\n# ${"x".repeat(2_100_000)}\n`);

    const { data } = await verifyContracts(fixture, { envelopeStatus: "any" });

    expect(data.checks.contracts.specs).toEqual([
      { relativePath: SPEC_PATH, change: "modified", classification: "unclassified", reason: "after-unavailable" },
    ]);
    expect(data.checks.contracts.status).toBe("partial");
    expect(data.contractDrift).toEqual([]);
    expect(data.verdict).toBe("review_required");
  }, 120_000);

  it("a spec directory replaced by a link that leaves the root is after-unavailable and the outside text never appears", async (context) => {
    const marker = "OUTSIDE_SECRET_MARKER_4711";
    const fixture = setup("c2-escape", BASE_FILES);
    const outside = makeRoot("c2-outside");
    writeFile(outside, "orders.yaml", openApi({ title: marker }));
    const linkPath = path.join(fixture.root, "specs");
    rmSync(linkPath, { recursive: true, force: true });
    mkdirSync(path.dirname(linkPath), { recursive: true });
    try {
      symlinkSync(outside, linkPath, "junction");
    } catch {
      context.skip("creating a directory link needs a privilege this machine does not grant");
      return;
    }
    try {
      const { envelope, data } = await verifyContracts(fixture, { envelopeStatus: "any" });

      expect(data.checks.contracts.specs).toEqual([
        { relativePath: SPEC_PATH, change: "modified", classification: "unclassified", reason: "after-unavailable" },
      ]);
      expect(data.checks.contracts.status).toBe("partial");
      expect(JSON.stringify(envelope)).not.toContain(marker);
    } finally {
      rmSync(linkPath, { recursive: true, force: true });
    }
  }, 120_000);
});
