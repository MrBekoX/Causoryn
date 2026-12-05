/**
 * adapters/rust cyclomatic complexity (WP9c): `attributes.cyclomatic` flows from the real syn
 * worker through the adapter mapper into the createSnapshot snapshot.
 *
 * Spec: docs/superpowers/plans/2026-12-05-wp9c-complexity.md (nodes with a body carry the key,
 * body-less trait methods do not; closures are not nodes and count toward the enclosing node).
 */
import { existsSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { createSnapshot } from "@causoryn/domain";
import { isCargoAvailable } from "../src/cargo.js";
import { analyzeRustWorkspace, type RustAdapterResult } from "../src/index.js";
import {
  buildRustWorkerBinary,
  RUST_WORKER_BINARY_PATH,
} from "../../../tests/rust-worker-build.js";

const cargoAvailable = isCargoAvailable();
if (cargoAvailable) {
  const build = buildRustWorkerBinary();
  if (build.status !== 0 || !existsSync(RUST_WORKER_BINARY_PATH)) {
    throw new Error(`worker build failed (exit=${String(build.status)})`);
  }
}

const WORKSPACE = [
  {
    path: "src/lib.rs",
    content: [
      "pub fn plain() {}",
      "pub fn branchy(a: bool, v: Vec<i32>) -> i32 {",
      "    if a && v.len() > 1 { return 1; }",
      "    let n = v.iter().filter(|x| **x > 0).count();",
      "    match n { 0 => 0, _ => 1 }",
      "}",
      "pub struct S;",
      "impl S { pub fn method(&self, a: bool) { while a {} } }",
      "pub trait T { fn required(&self); fn provided(&self, a: bool) { if a {} } }",
      "#[test]",
      "fn it_works() { for _ in 0..2 { branchy(true, vec![]); } }",
    ].join("\n"),
  },
];

describe.skipIf(!cargoAvailable)("adapters/rust cyclomatic complexity (WP9c)", () => {
  let result: RustAdapterResult;

  beforeAll(async () => {
    result = await analyzeRustWorkspace({ workspaceId: "adapter-rust-cyclomatic", files: WORKSPACE });
  }, 180_000);

  const attributes = (kind: string, qualifiedName: string): Record<string, unknown> | undefined =>
    result.nodes.find((node) => node.kind === kind && node.qualifiedName === qualifiedName)
      ?.attributes;

  it("Function, Method and Test nodes carry an integer cyclomatic value", () => {
    expect(result.workerAvailable).toBe(true);
    expect(result.analyzerVersion).toBe("0.2.0");
    expect(attributes("Function", "crate::plain")?.["cyclomatic"]).toBe(1);
    // if, &&, the non-wildcard match arm; the closure and `_` add nothing.
    expect(attributes("Function", "crate::branchy")?.["cyclomatic"]).toBe(4);
    expect(attributes("Method", "crate::S::method")?.["cyclomatic"]).toBe(2);
    expect(attributes("Method", "crate::T::provided")?.["cyclomatic"]).toBe(2);
    expect(attributes("Test", "crate::it_works")?.["cyclomatic"]).toBe(2);
  });

  it("a trait method without a default body has no key; other kinds are untouched", () => {
    const required = attributes("Method", "crate::T::required");
    expect(required).toBeDefined();
    expect(Object.keys(required ?? {})).not.toContain("cyclomatic");
    for (const node of result.nodes) {
      if (node.kind !== "Function" && node.kind !== "Method" && node.kind !== "Test") {
        expect(Object.keys(node.attributes ?? {})).not.toContain("cyclomatic");
      }
    }
    expect(attributes("File", "src/lib.rs")?.["sourceHash"]).toMatch(/^[0-9a-f]{64}$/);
  });

  it("the published snapshot keeps the attribute and the run is deterministic", async () => {
    const snapshot = createSnapshot({
      workspaceId: "adapter-rust-cyclomatic",
      revision: { id: "rev-rust-cc", sequence: 0 },
      configHash: "cfg",
      analyzerFingerprint: `rust-worker@${result.analyzerVersion}`,
      state: result.state === "partial" ? "partial" : "ready",
      createdAt: "2026-12-05T00:00:00.000Z",
      nodes: result.nodes,
      edges: result.edges,
      evidence: result.evidence,
    });
    const byName = new Map(snapshot.nodes.map((node) => [`${node.kind}:${node.qualifiedName}`, node]));
    expect(byName.get("Function:crate::branchy")?.attributes["cyclomatic"]).toBe(4);
    expect(byName.get("Method:crate::S::method")?.attributes["cyclomatic"]).toBe(2);
    expect(byName.get("Test:crate::it_works")?.attributes["cyclomatic"]).toBe(2);
    expect(byName.get("Method:crate::T::required")?.attributes["cyclomatic"]).toBeUndefined();
    const again = await analyzeRustWorkspace({ workspaceId: "adapter-rust-cyclomatic", files: WORKSPACE });
    expect(JSON.stringify(again)).toBe(JSON.stringify(result));
  }, 180_000);
});
