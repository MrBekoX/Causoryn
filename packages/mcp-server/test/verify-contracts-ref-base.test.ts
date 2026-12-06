import { describe, expect, it } from "vitest";

import {
  BASE_FILES,
  SERVICE_PATH,
  SERVICE_TS,
  SPEC_BREAKING,
  SPEC_PATH,
  SPEC_SAFE,
  commitAll,
  git,
  latestSnapshotId,
  makeRoot,
  openApi,
  openContext,
  registerFixtureCleanup,
  setup,
  verifyContracts,
  writeFile,
} from "./support/verify-contracts-fixture.js";

/**
 * End to end, through the real tool and real git repositories: the before side of a changed spec is read from
 * a git ref, and the check compares what that ref holds with the state the base snapshot was indexed from
 * (the rule itself is unit-tested in contract-ref-base.test.ts). The outcomes:
 * - the ref holds the base state: an exact comparison, whatever the line endings are;
 * - it does not, and the ref text equals the working tree: `unchanged-at-ref` (the change was committed after
 *   the base snapshot);
 * - it does not, and the texts differ: compared against the ref and reported, with a coverage gap that makes the
 *   check partial;
 * - the user named the ref (`baseRef`): the user defined the before state, so nothing is checked.
 */

registerFixtureCleanup();

const GAP = /1 spec\(s\) compared against a ref that is not the base snapshot state/;
const COMMITTED_CAVEAT = /committed after the base snapshot is not seen as a change/;
const CRLF = (text: string): string => text.replaceAll("\n", "\r\n");

/** A repository whose base snapshot was indexed from a working tree that differs from HEAD (a dirty base). */
function dirtyBase(label: string, dirtySpec: string) {
  const root = makeRoot(label);
  for (const [relativePath, text] of Object.entries(BASE_FILES)) writeFile(root, relativePath, text);
  git(root, ["init", "-q"]);
  commitAll(root);
  writeFile(root, SPEC_PATH, dirtySpec);
  const context = openContext(root);
  return { root, context, baseSnapshotId: latestSnapshotId(context) };
}

describe("a spec change committed after the base snapshot", () => {
  it("is never a clean pass: unchanged-at-ref, partial, review_required, and the note says what to do", async () => {
    // index (base snapshot) -> commit a breaking edit -> verify with no ref: HEAD already holds the edit.
    const fixture = setup("committed-after-base", BASE_FILES);
    writeFile(fixture.root, SPEC_PATH, SPEC_BREAKING);
    commitAll(fixture.root, "breaking edit, committed after the base snapshot was taken");

    const { data } = await verifyContracts(fixture);

    expect(data.checks.contracts.specs).toEqual([
      { relativePath: SPEC_PATH, change: "modified", classification: "unclassified", reason: "unchanged-at-ref" },
    ]);
    expect(data.checks.contracts.status).toBe("partial");
    expect(data.incompleteChecks).toEqual(["contracts"]);
    expect(data.verdict).toBe("review_required");
    expect(data.verdictRationale.map((rule) => rule.rule)).toContain("contract-risk");
    expect(data.verdictRationale[0]?.detail).toContain("unchanged-at-ref: 1");
    const limitations = data.checks.contracts.limitations.join("\n");
    expect(limitations).toMatch(COMMITTED_CAVEAT);
    expect(limitations).toMatch(/committed and then edited again/);
    expect(limitations).toMatch(/baseRef/);
    expect(limitations).toMatch(/preflightId/);
  }, 120_000);

  it("committed, then edited again (a cosmetic title change): compared against the ref, a coverage gap, never no_findings", async () => {
    const fixture = setup("committed-then-edited", BASE_FILES);
    writeFile(fixture.root, SPEC_PATH, SPEC_BREAKING);
    commitAll(fixture.root, "breaking edit, committed after the base snapshot was taken");
    writeFile(fixture.root, SPEC_PATH, SPEC_BREAKING.replace("Orders Public API", "Orders Public API (cosmetic)"));

    const { data } = await verifyContracts(fixture);

    expect(data.checks.contracts.specs).toEqual([{ relativePath: SPEC_PATH, change: "modified", classification: "classified" }]);
    // The drift is relative to the ref (a title change: nothing), so the breaking part is hidden. The gap says so.
    expect(data.contractDrift).toEqual([]);
    expect(data.checks.contracts.status).toBe("partial");
    const limitations = data.checks.contracts.limitations.join("\n");
    expect(limitations).toMatch(GAP);
    expect(limitations).toMatch(COMMITTED_CAVEAT);
    expect(data.incompleteChecks).toEqual(["contracts"]);
    expect(data.verdict).toBe("review_required");
    expect(data.verdict).not.toBe("no_findings");
  }, 120_000);

  it("a dirty base (indexed with an uncommitted edit) is partial, and the drift against HEAD is still listed and blocks", async () => {
    const fixture = dirtyBase("dirty-base", SPEC_SAFE);
    writeFile(fixture.root, SPEC_PATH, SPEC_BREAKING);

    const { data } = await verifyContracts(fixture);

    expect(data.contractDrift.map((entry) => entry.compatibility)).toContain("breaking_candidate");
    expect(data.checks.contracts.status).toBe("partial");
    const limitations = data.checks.contracts.limitations.join("\n");
    expect(limitations).toMatch(GAP);
    expect(limitations).toMatch(COMMITTED_CAVEAT);
    expect(data.verdict).toBe("blocking_findings");
  }, 120_000);

  it("a clean checkout (the base is HEAD) is compared exactly: blocking, and no committed-change caveat", async () => {
    const fixture = setup("clean-checkout", BASE_FILES);
    writeFile(fixture.root, SPEC_PATH, SPEC_BREAKING);

    const { data } = await verifyContracts(fixture);

    expect(data.checks.contracts.status).toBe("evaluated");
    expect(data.checks.contracts.specs).toEqual([{ relativePath: SPEC_PATH, change: "modified", classification: "classified" }]);
    expect(data.contractDrift.map((entry) => entry.compatibility)).toContain("breaking_candidate");
    expect(data.verdict).toBe("blocking_findings");
    const limitations = data.checks.contracts.limitations.join("\n");
    expect(limitations).not.toMatch(COMMITTED_CAVEAT);
    expect(limitations).not.toMatch(/committed and then edited again/);
    expect(limitations).not.toMatch(GAP);
  }, 120_000);

  it("a changed spec that is compared exactly next to one that is not still carries the caveat once", async () => {
    const other = "specs/other.yaml";
    const fixture = setup("mixed-exact-and-not", { ...BASE_FILES, [other]: openApi({ title: "Other" }) });
    writeFile(fixture.root, SPEC_PATH, SPEC_BREAKING);
    commitAll(fixture.root, "orders spec edit committed after the base snapshot");
    writeFile(fixture.root, other, openApi({ title: "Other (edited)" }));

    const { data } = await verifyContracts(fixture);

    const byPath = new Map(data.checks.contracts.specs?.map((entry) => [entry.relativePath, entry]));
    expect(byPath.get(SPEC_PATH)?.reason).toBe("unchanged-at-ref");
    expect(byPath.get(other)?.classification).toBe("classified");
    const limitations = data.checks.contracts.limitations.filter((line) => COMMITTED_CAVEAT.test(line));
    expect(limitations).toHaveLength(1);
  }, 120_000);

  it("with baseRef at the commit the change started from, the same edit is seen as breaking", async () => {
    const fixture = setup("baseref-first-commit", BASE_FILES);
    const firstCommit = git(fixture.root, ["rev-parse", "HEAD"]);
    writeFile(fixture.root, SPEC_PATH, SPEC_BREAKING);
    commitAll(fixture.root, "breaking edit");

    const { data } = await verifyContracts(fixture, { baseRef: firstCommit });

    expect(data.checks.contracts.status).toBe("evaluated");
    expect(data.contractDrift.map((entry) => entry.compatibility)).toContain("breaking_candidate");
    expect(data.verdict).toBe("blocking_findings");
  }, 120_000);

  it("an explicit baseRef is never gated: the user chose the before state (no gap, no unchanged-at-ref)", async () => {
    const fixture = setup("explicit-baseref", BASE_FILES);
    writeFile(fixture.root, SPEC_PATH, SPEC_BREAKING);
    commitAll(fixture.root, "breaking edit");

    const { data } = await verifyContracts(fixture, { baseRef: "HEAD" });

    expect(data.checks.contracts.specs).toEqual([{ relativePath: SPEC_PATH, change: "modified", classification: "classified" }]);
    expect(data.checks.contracts.status).toBe("evaluated");
    expect(data.contractDrift).toEqual([]);
    const limitations = data.checks.contracts.limitations.join("\n");
    expect(limitations).not.toMatch(/not the base snapshot state/);
    expect(limitations).not.toMatch(COMMITTED_CAVEAT);
  }, 120_000);

  it("an explicit baseRef on a dirty base is not gated either", async () => {
    const fixture = dirtyBase("explicit-dirty", SPEC_SAFE);
    writeFile(fixture.root, SPEC_PATH, SPEC_BREAKING);

    const { data } = await verifyContracts(fixture, { baseRef: "HEAD" });

    expect(data.checks.contracts.status).toBe("evaluated");
    expect(data.checks.contracts.limitations.join("\n")).not.toMatch(/not the base snapshot state/);
    expect(data.contractDrift.map((entry) => entry.compatibility)).toContain("breaking_candidate");
  }, 120_000);
});

describe("line endings are not a change when the ref holds the base state", () => {
  it("an LF base re-saved with CRLF and no content change is evaluated with no drift", async () => {
    const fixture = setup("eol-lf-to-crlf", BASE_FILES);
    writeFile(fixture.root, SPEC_PATH, CRLF(openApi()));

    const { data } = await verifyContracts(fixture);

    expect(data.checks.contracts.specs).toEqual([{ relativePath: SPEC_PATH, change: "modified", classification: "classified" }]);
    expect(data.checks.contracts.status).toBe("evaluated");
    expect(data.contractDrift).toEqual([]);
    expect(data.incompleteChecks).toEqual([]);
    expect(data.checks.contracts.limitations.join("\n")).not.toMatch(/not the base snapshot state/);
  }, 120_000);

  it("a CRLF-indexed base (autocrlf checkout of an LF blob) edited and saved as LF is evaluated", async () => {
    const root = makeRoot("eol-crlf-base-edit");
    for (const [relativePath, text] of Object.entries(BASE_FILES)) writeFile(root, relativePath, text);
    git(root, ["init", "-q"]);
    commitAll(root);
    // The checkout form of the LF blob under core.autocrlf=true: the working tree holds CRLF, the blob stays LF.
    writeFile(root, SPEC_PATH, CRLF(openApi()));
    const context = openContext(root);
    const fixture = { root, context, baseSnapshotId: latestSnapshotId(context) };
    writeFile(root, SPEC_PATH, SPEC_SAFE);

    const { data } = await verifyContracts(fixture);

    expect(data.checks.contracts.specs).toEqual([{ relativePath: SPEC_PATH, change: "modified", classification: "classified" }]);
    expect(data.checks.contracts.status).toBe("evaluated");
    expect(data.contractDrift).toEqual([]);
    expect(data.incompleteChecks).toEqual([]);
  }, 120_000);

  it("a CRLF-indexed base re-saved as LF with no content change is evaluated with no drift", async () => {
    const root = makeRoot("eol-crlf-base-resave");
    for (const [relativePath, text] of Object.entries(BASE_FILES)) writeFile(root, relativePath, text);
    git(root, ["init", "-q"]);
    commitAll(root);
    writeFile(root, SPEC_PATH, CRLF(openApi()));
    const context = openContext(root);
    const fixture = { root, context, baseSnapshotId: latestSnapshotId(context) };
    writeFile(root, SPEC_PATH, openApi());

    const { data } = await verifyContracts(fixture);

    expect(data.checks.contracts.status).toBe("evaluated");
    expect(data.contractDrift).toEqual([]);
  }, 120_000);

  it("a real breaking edit saved with CRLF against an LF base is still reported as breaking", async () => {
    const fixture = setup("eol-crlf-breaking", { [SPEC_PATH]: openApi(), [SERVICE_PATH]: SERVICE_TS });
    writeFile(fixture.root, SPEC_PATH, CRLF(SPEC_BREAKING));

    const { data } = await verifyContracts(fixture);

    expect(data.checks.contracts.status).toBe("evaluated");
    expect(data.contractDrift.map((entry) => entry.compatibility)).toContain("breaking_candidate");
    expect(data.verdict).toBe("blocking_findings");
  }, 120_000);
});
