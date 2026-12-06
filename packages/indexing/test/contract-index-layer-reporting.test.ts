import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  ContractIndexInput,
  ContractIndexResult,
  ContractIndexingPort,
} from "@causoryn/domain/ports";
import { InMemoryGraphRepository } from "@causoryn/graph";

import {
  createContractIndexService,
  createContractWorkspace,
  createEmptyWorkspace,
  type ContractWorkspace,
} from "./helpers/contract-workspace.js";

/**
 * How the contract layer reports a failing, noisy or truncating `ContractIndexingPort` (WP7b
 * review C3, SEC-4). The port is a stub here; the real port has its own tests in
 * packages/contracts. Evidence: K-036 truncation pattern, ADR-014 (the layer never throws).
 */

const FAILURE_MESSAGE = "Contract indexing failed unexpectedly; no contracts were indexed.";
const STDERR_PREFIX = "[causoryn] contract index: ";

const EMPTY_RESULT: ContractIndexResult = {
  analyzerId: "contracts-stub",
  analyzerVersion: "0.0.0",
  nodes: [],
  edges: [],
  diagnostics: [],
  notes: [],
  stats: { specFilesParsed: 0, contracts: 0, edges: 0, anchors: 0, truncated: false },
};

function stubPort(indexContracts: (input: ContractIndexInput) => ContractIndexResult): ContractIndexingPort {
  return { analyzerId: "contracts-stub", version: "0.0.0", indexContracts };
}

const workspaces: ContractWorkspace[] = [];
function track(workspace: ContractWorkspace): ContractWorkspace {
  workspaces.push(workspace);
  return workspace;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const workspace of workspaces.splice(0)) workspace.dispose();
});

function stderrLines(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map((call) => String(call[0])).filter((text) => text.startsWith(STDERR_PREFIX));
}

function serviceWith(workspace: ContractWorkspace, port: ContractIndexingPort, repository = new InMemoryGraphRepository()) {
  return createContractIndexService(workspace.root, repository, "ws-contract-index", port);
}

describe("a failing contract port", () => {
  it("becomes one fixed-text contracts/index-failed diagnostic and a partial snapshot, raw text on stderr only", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const workspace = track(createContractWorkspace());
    const port = stubPort(() => {
      throw new Error("RAWSECRET detail from inside the port");
    });
    const result = await serviceWith(workspace, port).runIndexAsync(workspace.root);

    expect(result.published).toBe(true);
    expect(result.state).toBe("partial");
    const failures = result.diagnostics.filter((entry) => entry.code === "contracts/index-failed");
    expect(failures).toHaveLength(1);
    expect(failures[0]?.message).toBe(FAILURE_MESSAGE);
    expect(failures[0]?.relativePath).toBe("");
    expect(JSON.stringify({ warnings: result.warnings, diagnostics: result.diagnostics })).not.toContain("RAWSECRET");
    expect(stderrLines(stderr).some((line) => line.includes("RAWSECRET"))).toBe(true);
    expect(result.snapshot.nodes.some((node) => node.kind === "ApiContract")).toBe(false);
  });

  it("does not take the synchronous run down either", () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const workspace = track(createContractWorkspace());
    const port = stubPort(() => {
      throw new Error("RAWSECRET sync");
    });
    const result = serviceWith(workspace, port).runIndex(workspace.root);
    expect(result.published).toBe(true);
    expect(result.diagnostics.filter((entry) => entry.code === "contracts/index-failed")).toHaveLength(1);
  });
});

describe("contract notes", () => {
  it("are summarised in one warning line with per-code counts and never become diagnostics", async () => {
    const workspace = track(createContractWorkspace());
    const note = (code: string, line: number) => ({ relativePath: "api/x.yaml", code, message: "fixed", line });
    const port = stubPort(() => ({
      ...EMPTY_RESULT,
      notes: [note("contracts/b-note", 3), note("contracts/a-note", 1), note("contracts/a-note", 2)],
    }));
    const result = await serviceWith(workspace, port).runIndexAsync(workspace.root);
    const lines = result.warnings.filter((warning) => warning.startsWith("contract notes"));
    expect(lines).toEqual(["contract notes (partial coverage): contracts/a-note x2, contracts/b-note x1"]);
    expect(result.diagnostics.some((entry) => entry.code.endsWith("-note"))).toBe(false);
  });
});

describe("a truncating contract port", () => {
  it("is reported once, partial, and the next incremental run still reuses the cached language files", async () => {
    const workspace = track(createContractWorkspace());
    const truncating = stubPort(() => ({
      ...EMPTY_RESULT,
      diagnostics: [
        { relativePath: "", code: "contracts/index-truncated", message: "Contract indexing hit its limits.", line: 1 },
      ],
      stats: { ...EMPTY_RESULT.stats, truncated: true },
    }));
    const service = serviceWith(workspace, truncating);

    const first = await service.runIndexAsync(workspace.root);
    expect(first.state).toBe("partial");
    expect(first.diagnostics.filter((entry) => entry.code === "contracts/index-truncated")).toHaveLength(1);

    workspace.write("src/extra.ts", "export function extra(): number { return 2; }\n");
    const next = await service.runIncrementalIndexAsync(workspace.root, ["src/extra.ts"]);
    expect(next.outcome).toBe("published");
    // A pathless contracts diagnostic must not invalidate the whole file-facts cache.
    expect(next.cachedFiles ?? 0).toBeGreaterThan(0);
    expect(next.diagnostics.filter((entry) => entry.code === "contracts/index-truncated")).toHaveLength(1);
  });
});

describe("the synchronous full run", () => {
  it("indexes the contracts of a spec-only workspace (no language file) as a partial snapshot", () => {
    const workspace = track(createEmptyWorkspace());
    workspace.write(
      "openapi.yaml",
      "openapi: 3.1.0\ninfo:\n  title: t\n  version: 1.0.0\npaths:\n  /ping:\n    get:\n      operationId: ping\n      responses:\n        \"200\": { description: ok }\n",
    );
    workspace.write("db/001.sql", "CREATE TABLE ping (id INTEGER NOT NULL);\n");
    const result = createContractIndexService(workspace.root).runIndex(workspace.root);
    expect(result.published).toBe(true);
    expect(result.state).toBe("partial");
    const contracts = result.snapshot.nodes
      .filter((node) => node.kind === "ApiContract" || node.kind === "SchemaContract")
      .map((node) => node.qualifiedName)
      .sort();
    expect(contracts).toEqual(["ping", "table:ping"]);
  });
});

describe("the raw-detail stderr logger", () => {
  it("writes at most 50 single-line, at most 500 character lines per run and one closing count", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const workspace = track(createContractWorkspace());
    const port = stubPort((input) => {
      for (let index = 0; index < 120; index += 1) {
        input.logRaw?.(`detail ${String(index)}\nsecond line ${"x".repeat(900)}`);
      }
      return EMPTY_RESULT;
    });
    await serviceWith(workspace, port).runIndexAsync(workspace.root);

    const lines = stderrLines(stderr);
    const details = lines.filter((line) => line.startsWith(`${STDERR_PREFIX}detail `));
    expect(details).toHaveLength(50);
    for (const line of details) {
      // One physical line: the only line break is the terminating one.
      expect(line.endsWith("\n")).toBe(true);
      expect(line.slice(0, -1)).not.toMatch(/[\r\n]/u);
      expect(line.length).toBeLessThanOrEqual(STDERR_PREFIX.length + 500 + 1);
    }
    expect(lines.filter((line) => line.includes("70 more detail line(s) suppressed"))).toHaveLength(1);
  });

  it("replaces terminal control characters before the line is clipped", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const workspace = track(createContractWorkspace());
    const hostile = "\u001b[31mred\u0007 bell \u0085 nel \u{2028} ls \u009b csi \u007f del";
    const port = stubPort((input) => {
      input.logRaw?.(hostile);
      return EMPTY_RESULT;
    });
    await serviceWith(workspace, port).runIndexAsync(workspace.root);

    const line = stderrLines(stderr).find((entry) => entry.includes("red"));
    expect(line).toBeDefined();
    const body = (line as string).slice(STDERR_PREFIX.length, -1);
    // None of the C0, DEL, C1 characters or the Unicode line separators may survive.
    expect(body).not.toMatch(/[\p{Cc}\u{2028}\u{2029}]/u);
    expect(body).toContain("red");
    expect(body).toContain("bell");
  });
});
