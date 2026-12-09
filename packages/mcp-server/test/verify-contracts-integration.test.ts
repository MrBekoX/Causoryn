import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { publishLayerlessSnapshot } from "../../../tests/helpers/layerless-snapshot.js";
import {
  VerifyChangeDataSchema,
  VerifyChangeInputSchema,
  verifyChangeTool,
} from "../src/index.js";
import {
  BASE_FILES,
  FIXED_NOW,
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
 * causoryn_verify_change with checks:["contracts"] is a real check. Every test builds a real
 * git repository (the BEFORE side of a changed spec is a git blob of the trusted commit), indexes it,
 * edits the working tree and runs the tool through the service entry. The hostile and awkward cases live in
 * verify-contracts-hardening.test.ts.
 */

registerFixtureCleanup();


/* ------------------------------------------------------------------ */
/* The engine's classification reaches the verdict                    */
/* ------------------------------------------------------------------ */

describe("verify_change contracts: classification of changed specs", () => {
  it("a removed required property is a breaking candidate and blocks; the before side is the git blob", async () => {
    const fixture = setup("ac1", BASE_FILES);
    writeFile(fixture.root, SPEC_PATH, SPEC_BREAKING);
    const statusBefore = git(fixture.root, ["status", "--porcelain"]);
    const headBefore = git(fixture.root, ["rev-parse", "HEAD"]);

    const { data } = await verifyContracts(fixture);

    expect(data.checks.contracts.status).toBe("evaluated");
    expect(data.contractDrift.map((entry) => entry.compatibility)).toContain("breaking_candidate");
    expect(data.verdict).toBe("blocking_findings");
    expect(data.verdictRationale[0]?.rule).toBe("blocking-finding");
    expect(data.checks.contracts.specs).toEqual([
      { relativePath: SPEC_PATH, change: "modified", classification: "classified" },
    ]);
    const limitations = data.checks.contracts.limitations.join("\n");
    expect(limitations).toContain("git ref HEAD (commit " + headBefore.slice(0, 12) + ")");
    // Read-only: the working tree, the index and HEAD are exactly as the test left them.
    expect(readFileSync(path.join(fixture.root, "specs", "orders.yaml"), "utf8")).toBe(SPEC_BREAKING);
    expect(git(fixture.root, ["status", "--porcelain"])).toBe(statusBefore);
    expect(git(fixture.root, ["rev-parse", "HEAD"])).toBe(headBefore);
  }, 120_000);

  it("the before side is the commit, not the base snapshot (a dirty base is named in the limitations)", async () => {
    // The base snapshot is indexed from an UNCOMMITTED edit (the required `currency` removed from the
    // Order response); the working tree then changes again in a backward-safe way. Against the base
    // snapshot that would be safe, against the trusted commit the removal is still there.
    const root = makeRoot("dirty-base");
    writeFile(root, SPEC_PATH, openApi());
    writeFile(root, SERVICE_PATH, SERVICE_TS);
    git(root, ["init", "-q"]);
    commitAll(root);
    writeFile(root, SPEC_PATH, SPEC_BREAKING);
    const context = openContext(root);
    const baseSnapshotId = latestSnapshotId(context);
    writeFile(root, SPEC_PATH, SPEC_BREAKING.replace("Orders Public API", "Orders Public API (renamed)"));

    const { data } = await verifyContracts({ root, context, baseSnapshotId });

    expect(data.contractDrift.map((entry) => entry.compatibility)).toContain("breaking_candidate");
    expect(data.verdict).toBe("blocking_findings");
    const limitations = data.checks.contracts.limitations.join("\n");
    expect(limitations).toMatch(/base snapshot was indexed from a working tree that differed from that commit/);
    expect(limitations).toMatch(/not from the base snapshot/);
  }, 120_000);

  it("a backward-safe edit is evaluated with no drift record", async () => {
    const fixture = setup("ac2-safe", BASE_FILES);
    writeFile(fixture.root, SPEC_PATH, SPEC_SAFE);

    const { data } = await verifyContracts(fixture);

    expect(data.checks.contracts.status).toBe("evaluated");
    expect(data.contractDrift).toEqual([]);
    expect(data.checks.contracts.specs?.[0]).toMatchObject({ change: "modified", classification: "classified" });
    // The contracts check adds nothing; the verdict is the graph-diff api-surface rule that already
    // fires for any changed contract node (documented: a safe contract edit is still an API surface edit).
    expect(data.verdict).toBe("review_required");
    expect(data.verdictRationale.map((rule) => rule.rule)).toEqual(["api-surface"]);
  }, 120_000);

  it("an added spec leaves no record and is listed as added", async () => {
    const fixture = setup("ac2-added", BASE_FILES);
    writeFile(
      fixture.root,
      "specs/payments.yaml",
      openApi().replaceAll("/orders", "/payments").replaceAll("createOrder", "createPayment").replaceAll("getOrder", "getPayment"),
    );

    const { data } = await verifyContracts(fixture);

    expect(data.checks.contracts.status).toBe("evaluated");
    expect(data.contractDrift).toEqual([]);
    expect(data.checks.contracts.specs).toEqual([
      { relativePath: "specs/payments.yaml", change: "added", classification: "classified" },
    ]);
  }, 120_000);

  it("a deleted spec is classified as removed (its contracts are gone)", async () => {
    const fixture = setup("ac2-removed", BASE_FILES);
    rmSync(path.join(fixture.root, "specs", "orders.yaml"));

    const { data } = await verifyContracts(fixture);

    expect(data.checks.contracts.status).toBe("evaluated");
    expect(data.checks.contracts.specs).toEqual([
      { relativePath: SPEC_PATH, change: "removed", classification: "classified" },
    ]);
    expect(data.contractDrift.length).toBeGreaterThan(0);
    expect(data.contractDrift.every((entry) => entry.changeKind === "removed")).toBe(true);
    expect(data.verdict).not.toBe("no_findings");
  }, 120_000);
});

/* ------------------------------------------------------------------ */
/* What cannot be compared is partial, never a clean pass             */
/* ------------------------------------------------------------------ */

describe("verify_change contracts: unclassified specs are partial", () => {
  const RAW_TOKEN = "ZZZ_RAW_PARSER_TEXT_MUST_NOT_LEAK";

  it("a broken working-tree spec is parse-failed, partial and review_required; no raw parser text is output", async () => {
    const fixture = setup("ac3-broken", BASE_FILES);
    writeFile(fixture.root, SPEC_PATH, `openapi: 3.1.0\ninfo: [ ${RAW_TOKEN}\npaths: { unclosed\n`);

    const { envelope, data } = await verifyContracts(fixture);

    expect(data.checks.contracts.status).toBe("partial");
    expect(data.incompleteChecks).toEqual(["contracts"]);
    expect(data.verdict).toBe("review_required");
    expect(data.verdictRationale[0]?.rule).toBe("contract-risk");
    expect(data.checks.contracts.specs).toEqual([
      { relativePath: SPEC_PATH, change: "modified", classification: "unclassified", reason: "parse-failed" },
    ]);
    expect(JSON.stringify(envelope)).not.toContain(RAW_TOKEN);
    // A broken spec must not look like "every contract removed -> breaking".
    expect(data.contractDrift).toEqual([]);
  }, 120_000);

  it("a spec the commit does not track (untracked before side) is before-unavailable", async () => {
    const root = makeRoot("ac3-untracked");
    writeFile(root, SERVICE_PATH, SERVICE_TS);
    git(root, ["init", "-q"]);
    commitAll(root);
    writeFile(root, SPEC_PATH, openApi());
    const context = openContext(root);
    const baseSnapshotId = latestSnapshotId(context);
    writeFile(root, SPEC_PATH, SPEC_SAFE);

    const { data } = await verifyContracts({ root, context, baseSnapshotId });

    expect(data.checks.contracts.status).toBe("partial");
    expect(data.checks.contracts.specs).toEqual([
      { relativePath: SPEC_PATH, change: "modified", classification: "unclassified", reason: "before-unavailable" },
    ]);
    expect(data.verdict).toBe("review_required");
  }, 120_000);

  it("a directory that is not a git repository gives before-unavailable, not an error", async () => {
    const fixture = setup("ac3-nogit", BASE_FILES, { commit: false });
    writeFile(fixture.root, SPEC_PATH, SPEC_SAFE);

    const { data } = await verifyContracts(fixture);

    expect(data.checks.contracts.status).toBe("partial");
    expect(data.checks.contracts.specs?.[0]).toMatchObject({ classification: "unclassified", reason: "before-unavailable" });
    expect(data.checks.contracts.limitations.join("\n")).toMatch(/no git commit could be resolved for ref HEAD/);
  }, 120_000);

  it("a repository without any commit gives before-unavailable, not an error", async () => {
    const root = makeRoot("ac3-nocommit");
    writeFile(root, SPEC_PATH, openApi());
    writeFile(root, SERVICE_PATH, SERVICE_TS);
    git(root, ["init", "-q"]);
    const context = openContext(root);
    const baseSnapshotId = latestSnapshotId(context);
    writeFile(root, SPEC_PATH, SPEC_SAFE);

    const { data } = await verifyContracts({ root, context, baseSnapshotId });

    expect(data.checks.contracts.status).toBe("partial");
    expect(data.checks.contracts.specs?.[0]).toMatchObject({ reason: "before-unavailable" });
  }, 120_000);

  it("the 26th changed spec is over-cap: 25 are compared, the rest are named, the check is partial", async () => {
    const files: Record<string, string> = { [SERVICE_PATH]: SERVICE_TS };
    const paths: string[] = [];
    for (let index = 0; index < 26; index += 1) {
      const specPath = `specs/s${String(index).padStart(2, "0")}.yaml`;
      paths.push(specPath);
      files[specPath] = openApi({ title: `S${String(index)}` })
        .replaceAll("/orders", `/s${String(index)}`)
        .replaceAll("createOrder", `create${String(index)}`)
        .replaceAll("getOrder", `get${String(index)}`);
    }
    const fixture = setup("ac3-26", files);
    for (const specPath of paths) {
      writeFile(fixture.root, specPath, (files[specPath] as string).replace("version: 1.0.0", "version: 1.0.1"));
    }

    const { data } = await verifyContracts(fixture);

    const specs = data.checks.contracts.specs ?? [];
    expect(specs).toHaveLength(25);
    expect(specs.filter((entry) => entry.reason === "over-cap")).toHaveLength(1);
    expect(specs.filter((entry) => entry.classification === "classified")).toHaveLength(24);
    expect(data.checks.contracts.status).toBe("partial");
    expect(data.verdict).toBe("review_required");
    const limitations = data.checks.contracts.limitations.join("\n");
    expect(limitations).toMatch(/truncated to 25 of 26/);
    expect(limitations).toMatch(/bounded to 25 changed files and 8 MiB/);
  }, 180_000);

  it("the 8 MiB spec text budget: the files beyond it are over-cap, in path order", async () => {
    const filler = (index: number): string => `x${String(index)}`.repeat(1).padEnd(960_000, "a");
    const bigSpec = (index: number, version: string): string =>
      openApi({ title: `Big${String(index)}` })
        .replaceAll("/orders", `/big${String(index)}`)
        .replaceAll("createOrder", `createBig${String(index)}`)
        .replaceAll("getOrder", `getBig${String(index)}`)
        .replace("version: 1.0.0", `version: ${version}\n  description: ${filler(index)}`);
    const files: Record<string, string> = { [SERVICE_PATH]: SERVICE_TS };
    for (let index = 0; index < 5; index += 1) files[`specs/big${String(index)}.yaml`] = bigSpec(index, "1.0.0");
    const fixture = setup("ac3-bytes", files);
    for (let index = 0; index < 5; index += 1) writeFile(fixture.root, `specs/big${String(index)}.yaml`, bigSpec(index, "1.0.1"));

    const { data } = await verifyContracts(fixture);

    const specs = data.checks.contracts.specs ?? [];
    expect(specs.map((entry) => entry.relativePath)).toEqual(
      [0, 1, 2, 3, 4].map((index) => `specs/big${String(index)}.yaml`),
    );
    expect(specs.filter((entry) => entry.classification === "classified")).toHaveLength(4);
    expect(specs[4]).toMatchObject({ classification: "unclassified", reason: "over-cap" });
    expect(data.checks.contracts.status).toBe("partial");
  }, 240_000);

  it("a contract index that hit its caps makes the check partial (the real index diagnostic, end to end)", async () => {
    // The index keeps 200 spec files; the 201st is dropped and reported by one truncation diagnostic.
    const tinySpec = (index: number, version: string): string =>
      `openapi: 3.1.0\ninfo:\n  title: T${String(index)}\n  version: ${version}\npaths:\n  /t${String(index)}:\n    get:\n      operationId: op${String(index)}\n      responses:\n        "200":\n          description: ok\n`;
    const files: Record<string, string> = { [SERVICE_PATH]: SERVICE_TS };
    for (let index = 0; index <= 200; index += 1) {
      files[`specs/c${String(index).padStart(3, "0")}.yaml`] = tinySpec(index, "1.0.0");
    }
    const fixture = setup("ac3-index-truncated", files);
    writeFile(fixture.root, "specs/c000.yaml", tinySpec(0, "1.0.1"));

    const { data } = await verifyContracts(fixture, { envelopeStatus: "partial" });

    expect(data.checks.contracts.specs?.[0]).toMatchObject({ relativePath: "specs/c000.yaml", classification: "classified" });
    expect(data.checks.contracts.status).toBe("partial");
    expect(data.checks.contracts.limitations.join("\n")).toMatch(/contract index of the working tree hit its caps/);
    expect(data.verdict).toBe("review_required");
    expect(data.verdictRationale.map((rule) => rule.rule)).toContain("contract-risk");
  }, 240_000);

  it("a spec named with shell metacharacters is read through argv only (no shell, no injected file)", async () => {
    const evilName = "specs/a;b$(x).yaml";
    const fixture = setup("ac3-argv", { ...BASE_FILES, [evilName]: openApi({ title: "Evil" }).replaceAll("/orders", "/evil").replaceAll("createOrder", "createEvil").replaceAll("getOrder", "getEvil") });
    writeFile(fixture.root, evilName, openApi({ title: "Evil v2" }).replaceAll("/orders", "/evil").replaceAll("createOrder", "createEvil").replaceAll("getOrder", "getEvil"));

    const { data } = await verifyContracts(fixture);

    expect(data.checks.contracts.specs).toEqual([
      { relativePath: evilName, change: "modified", classification: "classified" },
    ]);
    expect(existsSync(path.join(fixture.root, "x"))).toBe(false);
  }, 120_000);
});

/* ------------------------------------------------------------------ */
/* BaseRef handling                                                   */
/* ------------------------------------------------------------------ */

describe("verify_change contracts: baseRef", () => {
  it("rejects working-tree as a trusted ref (INVALID_ARGUMENT) even when only contracts is requested", async () => {
    const fixture = setup("ref-wt", BASE_FILES);
    await expect(
      verifyChangeTool(
        fixture.context,
        "req-wt",
        VerifyChangeInputSchema.parse({ baseSnapshot: fixture.baseSnapshotId, checks: ["contracts"], baseRef: "working-tree" }),
      ),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  }, 120_000);

  it("rejects an option-looking ref and creates no file", async () => {
    const fixture = setup("ref-option", BASE_FILES);
    await expect(
      verifyChangeTool(
        fixture.context,
        "req-opt",
        VerifyChangeInputSchema.parse({ baseSnapshot: fixture.baseSnapshotId, checks: ["contracts"], baseRef: "--output=x" }),
      ),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(existsSync(path.join(fixture.root, "x"))).toBe(false);
    expect(existsSync("x")).toBe(false);
  }, 120_000);

  it("a ref that does not resolve is INVALID_REVISION, like the architecture path", async () => {
    const fixture = setup("ref-missing", BASE_FILES);
    await expect(
      verifyChangeTool(
        fixture.context,
        "req-missing",
        VerifyChangeInputSchema.parse({ baseSnapshot: fixture.baseSnapshotId, checks: ["contracts"], baseRef: "no-such-branch" }),
      ),
    ).rejects.toMatchObject({ code: "INVALID_REVISION" });
  }, 120_000);

  it("an explicit ref reads the before side from that commit, and the note names ref and short SHA", async () => {
    const fixture = setup("ref-explicit", BASE_FILES);
    const firstCommit = git(fixture.root, ["rev-parse", "HEAD"]);
    // A second commit changes the spec in a safe way; comparing the working tree against the FIRST commit
    // still sees the original contract.
    writeFile(fixture.root, SPEC_PATH, SPEC_BREAKING);
    commitAll(fixture.root, "breaking spec");
    git(fixture.root, ["tag", "release-1", firstCommit]);
    writeFile(fixture.root, SPEC_PATH, SPEC_BREAKING.replace("Orders Public API", "Orders Public API 2"));

    const { data } = await verifyContracts(fixture, { baseRef: "release-1" });

    expect(data.checks.contracts.limitations.join("\n")).toContain(`git ref release-1 (commit ${firstCommit.slice(0, 12)})`);
    expect(data.contractDrift.map((entry) => entry.compatibility)).toContain("breaking_candidate");
  }, 120_000);
});

/* ------------------------------------------------------------------ */
/* Layer check and spec-less workspaces                               */
/* ------------------------------------------------------------------ */

describe("verify_change contracts: not evaluated and nothing to compare", () => {
  it("a base snapshot without a contract index is not_evaluated and inconclusive, with a re-index warning", async () => {
    const fixture = setup("ac4", BASE_FILES);
    // An old fingerprint with no derive segment at all (the other shape of "no contract layer").
    const oldSnapshotId = publishLayerlessSnapshot(fixture.context.repository, {
      rootPath: fixture.root,
      createdAt: FIXED_NOW,
      analyzerFingerprint: "fp3|ts@1.0.0",
    });

    const envelope = await verifyChangeTool(
      fixture.context,
      "req-ac4",
      VerifyChangeInputSchema.parse({ baseSnapshot: oldSnapshotId, checks: ["contracts"] }),
    );
    const data = VerifyChangeDataSchema.parse(envelope.data);

    expect(data.checks.contracts.status).toBe("not_evaluated");
    expect(data.verdict).toBe("inconclusive");
    expect(data.verdictRationale[0]?.rule).toBe("missing-input");
    expect(data.incompleteChecks).toEqual(["contracts"]);
    expect(data.checks.contracts.limitations.join("\n")).toMatch(/no contract index/);
    expect(envelope.warnings.join("\n")).toMatch(/re-index/);
  }, 120_000);

  it("a workspace without any spec evaluates to an empty check and says nothing was compared", async () => {
    const fixture = setup("ac6", { [SERVICE_PATH]: SERVICE_TS });
    writeFile(fixture.root, SERVICE_PATH, SERVICE_TS.replace("// body is intentionally empty", "return;"));

    const { data } = await verifyContracts(fixture);

    expect(data.checks.contracts.status).toBe("evaluated");
    expect(data.contractDrift).toEqual([]);
    expect(data.checks.contracts.specs).toBeUndefined();
    expect(data.incompleteChecks).toEqual([]);
    expect(data.verdict).toBe("no_findings");
  }, 120_000);
});

/* ------------------------------------------------------------------ */
/* Links of the changed code                                          */
/* ------------------------------------------------------------------ */

describe("verify_change contracts: links of the changed code", () => {
  it("the contract links of an edited handler file are listed as retained", async () => {
    const fixture = setup("ac5-retained", BASE_FILES);
    writeFile(fixture.root, SERVICE_PATH, SERVICE_TS.replace("// body is intentionally empty", "return;"));

    const { data } = await verifyContracts(fixture);

    const links = data.checks.contracts.links ?? [];
    expect(links.length).toBeGreaterThan(0);
    expect(links.every((link) => link.state === "retained" && link.edgeKind === "PRODUCES_CONTRACT")).toBe(true);
    // The contract node is named by the OpenAPI operationId.
    expect(links.map((link) => link.contractName).sort()).toEqual(["createOrder", "getOrder"]);
    expect(links[0]?.from.relativePath).toBe(SERVICE_PATH);
    expect(links[0]?.evidenceIds.length).toBeGreaterThan(0);
    expect(data.contractDrift).toEqual([]);
    expect(data.verdict).toBe("no_findings");
  }, 120_000);

  it("losing every producer of a contract that stays is a risk record and review_required", async () => {
    const fixture = setup("ac5-lost", BASE_FILES);
    writeFile(fixture.root, SERVICE_PATH, SERVICE_TS.replace('  router.post("/orders", createOrderHandler);\n', ""));

    const { data } = await verifyContracts(fixture);

    expect((data.checks.contracts.links ?? []).some((link) => link.state === "lost" && link.contractName === "createOrder")).toBe(true);
    const risk = data.contractDrift.find((entry) => entry.matchKey.startsWith("link:"));
    expect(risk).toMatchObject({ name: "createOrder", compatibility: "risk", changeKind: "modified" });
    expect(data.verdict).toBe("review_required");
    expect(data.verdictRationale[0]?.rule).toBe("contract-risk");
  }, 120_000);

  it("a producer that moves to another file is no finding", async () => {
    const fixture = setup("ac5-moved", BASE_FILES);
    writeFile(fixture.root, SERVICE_PATH, SERVICE_TS.replace('  router.post("/orders", createOrderHandler);\n', ""));
    writeFile(
      fixture.root,
      "src/orders-routes.ts",
      `import type { Router } from "./orders-service.js";\n\nexport function registerOrderCreation(router: Router): void {\n  router.post("/orders", () => undefined);\n}\n`,
    );

    const { data } = await verifyContracts(fixture);

    const states = (data.checks.contracts.links ?? []).filter((link) => link.contractName === "createOrder").map((link) => link.state).sort();
    expect(states).toEqual(["added", "lost"]);
    expect(data.contractDrift).toEqual([]);
    // The contracts check raises nothing. The moved registration is on a receiver the adapter cannot prove to be a
    // server (an interface-typed parameter), so it is kept as an unproven site on its File node and gets no Endpoint
    // node. The graph-diff api-surface rule counts changed Endpoint and contract nodes, not contract edges, so it has
    // nothing to report: the move shows only in the links above.
    expect(data.verdictRationale.map((rule) => rule.rule)).toEqual(["clean-and-resolved"]);
  }, 120_000);
});

/* ------------------------------------------------------------------ */
/* Determinism, CRLF, side effects                                    */
/* ------------------------------------------------------------------ */

describe("verify_change contracts: determinism, CRLF and side effects", () => {
  it("two runs over the same input give a byte-identical report", async () => {
    const fixture = setup("ac7-determinism", BASE_FILES);
    writeFile(fixture.root, SPEC_PATH, SPEC_BREAKING);
    writeFile(fixture.root, SERVICE_PATH, SERVICE_TS.replace("// body is intentionally empty", "return;"));

    const first = await verifyContracts(fixture, { checks: ["contracts", "graph-diff"] });
    const second = await verifyContracts(fixture, { checks: ["contracts", "graph-diff"] });

    expect(JSON.stringify(second.data)).toBe(JSON.stringify(first.data));
    expect(second.data.reportId).toBe(first.data.reportId);
  }, 180_000);

  it("a real edit saved with CRLF line endings against an LF git blob is compared by content: evaluated, no drift", async () => {
    const fixture = setup("ac7-crlf", BASE_FILES);
    const crlf = SPEC_SAFE.replaceAll("\n", "\r\n");
    writeFile(fixture.root, SPEC_PATH, crlf);
    // Prove the fixture is what the test says: the blob in HEAD is LF, the working tree is CRLF.
    expect(git(fixture.root, ["cat-file", "blob", `HEAD:${SPEC_PATH}`]).includes("\r")).toBe(false);
    expect(readFileSync(path.join(fixture.root, "specs", "orders.yaml"), "utf8").includes("\r\n")).toBe(true);

    const { data } = await verifyContracts(fixture);

    expect(data.checks.contracts.status).toBe("evaluated");
    expect(data.contractDrift).toEqual([]);
    expect(data.checks.contracts.specs).toEqual([
      { relativePath: SPEC_PATH, change: "modified", classification: "classified" },
    ]);
  }, 120_000);

  it("writes nothing to stdout", async () => {
    const fixture = setup("ac7-stdout", BASE_FILES);
    writeFile(fixture.root, SPEC_PATH, SPEC_BREAKING);
    const stdout = vi.spyOn(process.stdout, "write");

    await verifyContracts(fixture);

    expect(stdout).not.toHaveBeenCalled();
  }, 120_000);

  it("a default run without the contracts check carries no contract keys (existing reports are unchanged)", async () => {
    const fixture = setup("ac7-default", BASE_FILES);
    writeFile(fixture.root, SPEC_PATH, SPEC_BREAKING);

    const { data } = await verifyContracts(fixture, { checks: ["graph-diff", "test-plan"] });

    expect(data.checks.contracts.status).toBe("not_requested");
    expect(data.checks.contracts.specs).toBeUndefined();
    expect(data.checks.contracts.links).toBeUndefined();
  }, 120_000);
});
