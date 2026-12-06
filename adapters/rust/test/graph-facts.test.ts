/**
 * adapters/rust graph facts (WP3-Rust, CD2): Test / TESTS, IMPLEMENTS / INHERITS and IMPORTS
 * flow from the real syn worker through the adapter mapper into createSnapshot.
 *
 * The workspace is a small Cargo-style layout sent as in-memory sources (nothing is written
 * to disk). The expectations mirror the TypeScript adapter conventions: Test nodes under
 * their file, TESTS/IMPLEMENTS/INHERITS/IMPORTS edges with honest resolution labels.
 */
import { existsSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { createSnapshot, type SnapshotEdgeInput } from "@causoryn/domain";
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
  { path: "src/lib.rs", content: ["pub mod shapes;", "mod circle;", "pub fn area_of(s: &dyn shapes::Shape) -> f64 { s.area() }", "#[cfg(test)]", "mod tests {", "    use super::*;", "    #[test]", "    fn computes() { area_of(todo!()); }", "}"].join("\n") },
  { path: "src/shapes.rs", content: "pub trait Named {}\npub trait Shape: Named + Send { fn area(&self) -> f64; }\n" },
  { path: "src/circle.rs", content: ["use crate::shapes::{Named, Shape};", "use std::fmt;", "pub struct Circle;", "impl Named for Circle {}", "impl Shape for Circle { fn area(&self) -> f64 { 1.0 } }", "impl fmt::Display for Circle {}"].join("\n") },
  { path: "tests/api.rs", content: ["mod common;", "use common::setup;", "#[tokio::test]", "async fn works() { setup(); }"].join("\n") },
  { path: "tests/common/mod.rs", content: "pub fn setup() {}\n" },
];

function key(edge: SnapshotEdgeInput): string {
  return `${edge.kind} ${edge.from.qualifiedName} -> ${edge.to.qualifiedName} [${edge.resolution}]`;
}

describe.skipIf(!cargoAvailable)("adapters/rust graph facts", () => {
  let result: RustAdapterResult;
  let edges: Set<string>;

  beforeAll(async () => {
    result = await analyzeRustWorkspace({ workspaceId: "adapter-rust-facts", files: WORKSPACE });
    edges = new Set(result.edges.map(key));
  }, 180_000);

  it("reports import edges and stays ready", () => {
    expect(result.workerAvailable).toBe(true);
    expect(result.capabilities.importEdges).toBe(true);
    expect(result.state).toBe("ready");
  });

  it("maps Test nodes and TESTS edges (heuristic stays heuristic)", () => {
    const tests = result.nodes
      .filter((node) => node.kind === "Test")
      .map((node) => node.qualifiedName)
      .sort();
    expect(tests).toEqual(["crate::tests::api::works", "crate::tests::computes"]);
    // `area_of` lives in another module and the call has no import evidence: heuristic.
    expect(edges.has("TESTS crate::tests::computes -> crate::area_of [heuristic]")).toBe(true);
    // Same for `setup()` imported via `use common::setup`: calls are not import-resolved.
    expect(edges.has("TESTS crate::tests::api::works -> crate::tests::common::setup [heuristic]")).toBe(true);
    expect([...edges].some((e) => e.startsWith("TESTS ") && e.endsWith("[verified]"))).toBe(false);
  });

  it("maps IMPLEMENTS / INHERITS with exact paths verified and std heuristic", () => {
    expect(edges.has("IMPLEMENTS crate::circle::Circle -> crate::shapes::Shape [verified]")).toBe(true);
    expect(edges.has("IMPLEMENTS crate::circle::Circle -> crate::shapes::Named [verified]")).toBe(true);
    expect(edges.has("IMPLEMENTS crate::circle::Circle -> std::fmt::Display [heuristic]")).toBe(true);
    expect(edges.has("INHERITS crate::shapes::Shape -> crate::shapes::Named [verified]")).toBe(true);
    expect(edges.has("INHERITS crate::shapes::Shape -> Send [heuristic]")).toBe(true);
  });

  it("maps IMPORTS for mod declarations and use paths", () => {
    expect(edges.has("IMPORTS src/lib.rs -> src/shapes.rs [verified]")).toBe(true);
    expect(edges.has("IMPORTS src/lib.rs -> src/circle.rs [verified]")).toBe(true);
    expect(edges.has("IMPORTS src/circle.rs -> src/shapes.rs [verified]")).toBe(true);
    expect(edges.has("IMPORTS tests/api.rs -> tests/common/mod.rs [verified]")).toBe(true);
    expect(edges.has("IMPORTS src/circle.rs -> std [heuristic]")).toBe(true);
  });

  it("feeds createSnapshot and is deterministic for any input order", async () => {
    const snapshot = createSnapshot({
      workspaceId: "adapter-rust-facts",
      revision: { id: "rev-rust-facts", sequence: 0 },
      configHash: "adapter-rust-facts-config",
      analyzerFingerprint: `rust-worker@${result.analyzerVersion}`,
      state: "ready",
      createdAt: "2026-12-05T00:00:00.000Z",
      nodes: result.nodes,
      edges: result.edges,
      evidence: result.evidence,
    });
    for (const kind of ["TESTS", "IMPLEMENTS", "INHERITS", "IMPORTS"] as const) {
      expect(snapshot.edges.some((edge) => edge.kind === kind)).toBe(true);
    }
    for (const edge of snapshot.edges) {
      if (edge.resolution === "verified") expect(edge.evidenceIds.length).toBeGreaterThan(0);
    }
    const reversed = await analyzeRustWorkspace({
      workspaceId: "adapter-rust-facts",
      files: [...WORKSPACE].reverse(),
    });
    expect(JSON.stringify(reversed)).toBe(JSON.stringify(result));
  }, 180_000);
});
