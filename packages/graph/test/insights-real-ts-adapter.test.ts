import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createSnapshot, type SnapshotGraph } from "@causoryn/domain";

import { analyzeTypeScriptProgram } from "../../../adapters/typescript/src/index.js";
import { findDeadCode } from "../src/insights-dead-code.js";
import { previewSafeDelete } from "../src/insights-refactor-preview.js";

/**
 * C1 / C2 regression built from REAL `analyzeTypeScriptProgram` output (not a hand-made graph).
 * The real adapter emits CALLS, IMPORTS and CONTAINS but no REFERENCES edges: a type
 * annotation, a function passed as a value and a JSX component all leave no usage edge, so a
 * live symbol can look dead. The engines must not call such symbols high-confidence dead.
 */

const SOURCES = [
  {
    relativePath: "src/util.ts",
    content: [
      "export interface Options { verbose: boolean }",
      "export function asCallback(value: number): number { return value + 1; }",
      "export function plainHelper(): number { return 1; }",
      "export function neverUsed(): void {}",
      "",
    ].join("\n"),
  },
  {
    relativePath: "src/Button.tsx",
    content: "export function Button(): unknown { return null; }\n",
  },
  {
    relativePath: "src/App.tsx",
    content: [
      'import { Button } from "./Button";',
      "export function viaJsx(): unknown { return <Button />; }",
      "",
    ].join("\n"),
  },
  {
    relativePath: "src/index.ts",
    content: [
      'import { asCallback, plainHelper, type Options } from "./util";',
      'import { viaJsx } from "./App";',
      "export function run(options: Options): number {",
      "  viaJsx();",
      "  return [1].map(asCallback).length + plainHelper() + (options.verbose ? 1 : 0);",
      "}",
      "",
    ].join("\n"),
  },
  {
    relativePath: "src/cli.ts",
    content: ['import { run } from "./index";', "run({ verbose: true });", ""].join("\n"),
  },
];

const TSCONFIG = {
  relativePath: "tsconfig.json",
  content: JSON.stringify({ compilerOptions: { jsx: "preserve", strict: true, module: "esnext", moduleResolution: "bundler" } }),
};

let tempRoot = "";
let snapshot: SnapshotGraph;
let edgeKinds: ReadonlySet<string>;

beforeAll(() => {
  tempRoot = mkdtempSync(path.join(os.tmpdir(), "causoryn-insights-real-ts-"));
  const result = analyzeTypeScriptProgram({
    workspaceId: "ws_insights_real",
    rootDir: tempRoot,
    configFiles: [TSCONFIG],
    sources: SOURCES,
  });
  edgeKinds = new Set(result.edges.map((edge) => edge.kind));
  snapshot = createSnapshot({
    workspaceId: "ws_insights_real",
    revision: { id: "rev-1", sequence: 1 },
    configHash: "cfg",
    analyzerFingerprint: "ts-adapter",
    state: "ready",
    createdAt: "2026-12-05T00:00:00.000Z",
    nodes: result.nodes,
    edges: result.edges,
  });
});

afterAll(() => {
  if (tempRoot.length > 0) rmSync(tempRoot, { recursive: true, force: true });
});

const LIVE_BUT_EDGELESS = ["Options", "asCallback", "viaJsx", "Button"] as const;

describe("insights over real TypeScript adapter output", () => {
  it("documents the adapter fact the engines must respect: no REFERENCES edges", () => {
    expect(edgeKinds.has("IMPORTS")).toBe(true);
    expect(edgeKinds.has("CALLS")).toBe(true);
    expect(edgeKinds.has("REFERENCES")).toBe(false);
  });

  it.each([
    ["main", [{ relativePath: "package.json", content: JSON.stringify({ name: "app", main: "src/index.ts" }) }]],
    ["bin only", [{ relativePath: "package.json", content: JSON.stringify({ name: "cli", bin: { cli: "src/cli.ts" } }) }]],
  ])("never reports live type/value/JSX-only symbols as high-confidence dead (%s manifest)", (_label, manifests) => {
    const result = findDeadCode(snapshot, { manifests });
    for (const name of LIVE_BUT_EDGELESS) {
      const entry = result.candidates.find((candidate) => candidate.qualifiedName === name);
      expect(entry?.confidence ?? "not-reported", name).not.toBe("high");
    }
    expect(result.candidates.some((candidate) => candidate.confidence === "high")).toBe(false);
    const row = result.coverage.find((coverage) => coverage.language === "typescript");
    expect(row?.maxConfidence).toBe("medium");
    expect(row?.note).toMatch(/type, JSX and value references/i);
  });

  it("does not call a type-annotated interface or a callback-passed function safe to delete", () => {
    for (const symbol of ["Options", "asCallback"]) {
      const result = previewSafeDelete(snapshot, { symbol });
      expect(result.status, symbol).toBe("ok");
      expect(result.verdict, symbol).not.toBe("safe");
    }
  });
});
