import { describe, expect, it } from "vitest";

import { PreflightChangeDataSchema, PreflightChangeInputSchema, preflightChange } from "../src/index.js";
import {
  SPEC_BREAKING,
  SPEC_PATH,
  commitAll,
  git,
  latestSnapshotId,
  makeRoot,
  openApi,
  openContext,
  registerFixtureCleanup,
  verifyContracts,
  writeFile,
} from "./support/verify-contracts-fixture.js";

/**
 * The three contract tools agree on one real index. A workspace has one OpenAPI spec and one
 * TypeScript Express route whose framework-linked handler serves the `getOrder` operation. The
 * route registration (`app.get(...)`) is a contract anchor of the index; the handler is the producer.
 *
 * - causoryn_preflight_change on the handler's file lists the contract with that handler as producer;
 * - after a commit and a breaking edit of the spec (plus an edit of the handler), causoryn_verify_change
 *   with checks ["contracts"] reports the breaking drift and a link entry for the same handler.
 *
 * Everything runs through the real index of a real git repository: no graph is hand-built.
 *
 * The receiver is called `server`, not `app` or `router`: the line scanner of the contract layer reads
 * those two names and would make the registering FILE the producer. A receiver bound to `express()`
 * with another name is only known to the adapter, so the producer is the handler function.
 */

registerFixtureCleanup();

const HANDLER_PATH = "src/orders-handlers.ts";
const SERVER_PATH = "src/server.ts";

const HANDLER_TS = [
  "export function getOrderHandler(req: unknown, res: unknown): void {",
  "  void req;",
  "  void res;",
  "}",
  "",
].join("\n");

const SERVER_TS = [
  'import express from "express";',
  'import { getOrderHandler } from "./orders-handlers.js";',
  "",
  "const server = express();",
  'server.get("/orders/:orderId", getOrderHandler);',
  "",
].join("\n");

describe("contract checks agree across preflight and verify over one index", () => {
  it("the Express handler is the producer in preflight, and its drift and link show up in verify", async () => {
    const root = makeRoot("cross-tool");
    writeFile(root, SPEC_PATH, openApi());
    writeFile(root, HANDLER_PATH, HANDLER_TS);
    writeFile(root, SERVER_PATH, SERVER_TS);
    git(root, ["init", "-q"]);
    commitAll(root);
    const context = openContext(root);
    const baseSnapshotId = latestSnapshotId(context);

    // 1. Preflight on the handler's file: the contract is listed and the handler is its producer.
    const preflightEnvelope = await preflightChange(
      context,
      "req-cross-preflight",
      PreflightChangeInputSchema.parse({
        intent: "change the order handler",
        targetFiles: [HANDLER_PATH],
        baseSnapshot: baseSnapshotId,
      }),
    );
    const preflight = PreflightChangeDataSchema.parse(preflightEnvelope.data);
    const listed = preflight.contractChecks.find((check) => check.contractName === "getOrder");
    expect(listed, JSON.stringify(preflight.contractChecks)).toBeDefined();
    expect(listed?.relation).toBe("produces");
    expect(listed?.classification).toBe("unknown");
    expect(preflight.limitations.join("\n")).not.toContain("no contract index");

    // 2. Break the spec and edit the handler in the working tree; verify reports both.
    writeFile(root, SPEC_PATH, SPEC_BREAKING);
    writeFile(root, HANDLER_PATH, HANDLER_TS.replace("  void res;\n", "  void res;\n  return;\n"));
    const { envelope, data } = await verifyContracts({ root, context, baseSnapshotId }, { envelopeStatus: "partial" });
    // The envelope is partial only because the fixture does not install `express`; nothing else is missing.
    expect(envelope.warnings.filter((warning) => warning.startsWith("diagnostic:") && !warning.includes("express"))).toEqual([]);

    expect(data.checks.contracts.status).toBe("evaluated");
    expect(data.contractDrift.map((entry) => entry.compatibility)).toContain("breaking_candidate");
    expect(data.verdict).toBe("blocking_findings");
    const link = (data.checks.contracts.links ?? []).find((entry) => entry.contractName === "getOrder");
    expect(link, JSON.stringify(data.checks.contracts.links)).toMatchObject({
      state: "retained",
      edgeKind: "PRODUCES_CONTRACT",
    });
    expect(link?.from.relativePath).toBe(HANDLER_PATH);
    expect(link?.from.qualifiedName).toBe("getOrderHandler");
  }, 180_000);
});
