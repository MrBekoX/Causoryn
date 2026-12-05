import type { GraphNode, SnapshotGraph } from "@causoryn/domain";

import { createPathContext, normalizeReportPath, type PathIndex } from "./coverage-paths.js";
import { filePathOf } from "./test-plan-signals.js";

/**
 * Maps test names recorded by coverage reports (lcov `TN`, coverage.py contexts) onto graph
 * nodes (WP8 / D21). A name is only ever resolved to nodes that exist in the snapshot —
 * a test identity is never invented. Rules, in order:
 *   1. exact Test-node `qualifiedName` (after dropping a coverage.py phase suffix `|run`),
 *      unique among Test nodes;
 *   2. pytest node id `path::name` (class parts allowed, `[params]` ignored): the unique Test
 *      node of that file named `name`, else the test file's File node (file-level identity);
 *   3. a Test node whose `qualifiedName` and the name are dot-aligned suffixes of each other
 *      (coverage.py `dynamic_context = test_function`: "module.Class.test_fn"), unique.
 * Anything else — including ambiguity — is unmapped. Every rule is a hash lookup: resolving a
 * name never scans the Test nodes that share its last segment.
 */

export interface TestNameResolver {
  /** Graph nodes standing for the named test; empty when the name cannot be mapped. */
  resolve(name: string): readonly GraphNode[];
}

const PHASES: readonly string[] = ["|run", "|setup", "|teardown"];
const NO_CONTEXT = createPathContext(undefined, undefined);

function stripPhase(name: string): string {
  for (const phase of PHASES) {
    if (name.length > phase.length && name.endsWith(phase)) return name.slice(0, name.length - phase.length);
  }
  return name;
}

function lastDotSegment(name: string): string {
  const idx = name.lastIndexOf(".");
  return idx === -1 ? name : name.slice(idx + 1);
}

/** "test_x[param-1]" -> "test_x". */
function stripParameters(name: string): string {
  const idx = name.indexOf("[");
  return idx === -1 ? name : name.slice(0, idx);
}

function pushTo(map: Map<string, GraphNode[]>, key: string, node: GraphNode): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [node]);
  else list.push(node);
}

export function createTestNameResolver(snapshot: SnapshotGraph, fileIndex: PathIndex): TestNameResolver {
  const testsByQualifiedName = new Map<string, GraphNode[]>();
  /** Every dot-aligned suffix of every Test `qualifiedName` (the whole name included). */
  const testsBySuffix = new Map<string, GraphNode[]>();
  const testsByFile = new Map<string, GraphNode[]>();
  const fileNodeByPath = new Map<string, GraphNode>();
  for (const node of snapshot.nodes) {
    if (node.kind === "Test") {
      const name = node.qualifiedName;
      pushTo(testsByQualifiedName, name, node);
      pushTo(testsBySuffix, name, node);
      let dot = name.indexOf(".");
      while (dot !== -1) {
        pushTo(testsBySuffix, name.slice(dot + 1), node);
        dot = name.indexOf(".", dot + 1);
      }
      if (node.location !== undefined) pushTo(testsByFile, node.location.relativePath, node);
    } else if (node.kind === "File") {
      const path = filePathOf(node);
      const existing = fileNodeByPath.get(path);
      if (existing === undefined || node.id < existing.id) fileNodeByPath.set(path, node);
    }
  }
  const cache = new Map<string, readonly GraphNode[]>();

  /** Rule 3: nodes whose name and `bare` are dot-aligned suffixes of each other; unique or none. */
  const resolveDotAligned = (bare: string): readonly GraphNode[] => {
    const found = new Map<string, GraphNode>();
    for (const node of testsBySuffix.get(bare) ?? []) found.set(node.id, node);
    let dot = bare.indexOf(".");
    while (dot !== -1) {
      for (const node of testsByQualifiedName.get(bare.slice(dot + 1)) ?? []) found.set(node.id, node);
      dot = bare.indexOf(".", dot + 1);
    }
    return found.size === 1 ? [...found.values()] : [];
  };

  const resolveUncached = (name: string): readonly GraphNode[] => {
    const base = stripPhase(name);
    for (const candidate of [name, base]) {
      const exact = testsByQualifiedName.get(candidate);
      if (exact !== undefined) return exact.length === 1 ? exact : [];
    }
    if (base.includes("::")) {
      const parts = base.split("::");
      const normalized = normalizeReportPath(parts[0] as string, NO_CONTEXT);
      if (normalized.kind !== "ok") return [];
      const filePath = fileIndex.resolve(normalized.path);
      if (filePath.kind !== "mapped") return [];
      const testName = stripParameters(parts[parts.length - 1] as string);
      const named = (testsByFile.get(filePath.path) ?? []).filter(
        (node) => lastDotSegment(node.qualifiedName) === testName,
      );
      if (named.length === 1) return named;
      const fileNode = fileNodeByPath.get(filePath.path);
      return fileNode === undefined ? [] : [fileNode];
    }
    return resolveDotAligned(stripParameters(base));
  };

  return {
    resolve(name: string): readonly GraphNode[] {
      let result = cache.get(name);
      if (result === undefined) {
        result = resolveUncached(name);
        cache.set(name, result);
      }
      return result;
    },
  };
}
