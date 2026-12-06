import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { InMemoryGraphRepository } from "@causoryn/graph";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { IndexService } from "../src/index.js";
import { computePublicInterfaceHash } from "../src/interface-hash.js";
import { createTestIndexingAdapters } from "./helpers/default-adapters.js";

/**
 * WP9c: `attributes.cyclomatic` changes with every body edit, so it must not enter the
 * public interface hash (early cutoff for dependents), and an incremental run must still
 * publish the new value for the edited function.
 */

describe("cyclomatic and the public interface hash", () => {
  const fileNodes = (attributes: Record<string, unknown>) => [
    { kind: "File" as const, qualifiedName: "src/a.ts", relativePath: "src/a.ts", attributes: { sourceHash: "x" } },
    { kind: "Function" as const, qualifiedName: "a", relativePath: "src/a.ts", language: "typescript", attributes },
  ];
  const content = "export function a(): number { return 1; }\n";

  it("ignores the key: a body edit that changes the metric keeps the hash", () => {
    const none = computePublicInterfaceHash("typescript", content, fileNodes({}));
    expect(computePublicInterfaceHash("typescript", content, fileNodes({ cyclomatic: 1 }))).toBe(none);
    expect(computePublicInterfaceHash("typescript", content, fileNodes({ cyclomatic: 42 }))).toBe(none);
  });

  it("still sees a real attribute change (control)", () => {
    const none = computePublicInterfaceHash("typescript", content, fileNodes({}));
    expect(computePublicInterfaceHash("typescript", content, fileNodes({ framework: "express" }))).not.toBe(none);
  });
});

describe("cyclomatic through the incremental pipeline", () => {
  let root: string;
  let repository: InMemoryGraphRepository;
  let policy: WorkspaceAccessPolicy;
  const adapters = createTestIndexingAdapters();

  const service = (): IndexService =>
    new IndexService({
      workspaceId: "cyclo-ws",
      policy,
      repository,
      adapters,
      clock: () => "2026-12-05T00:00:00.000Z",
      limits: { maxFiles: 100 },
    });

  const write = (name: string, body: string): void => {
    writeFileSync(path.join(root, "src", name), body, "utf8");
  };

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "causoryn-cyclo-"));
    mkdirSync(path.join(root, "src"), { recursive: true });
    write("a.ts", "export function a(x: number): number {\n  return x;\n}\n");
    write("b.ts", 'import { a } from "./a";\nexport function b(): number { return a(1) + 1; }\n');
    repository = new InMemoryGraphRepository();
    policy = WorkspaceAccessPolicy.create({ allowRoots: [root] });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const metric = (snapshot: { readonly nodes: readonly { readonly kind: string; readonly qualifiedName: string; readonly attributes: Readonly<Record<string, unknown>> }[] }, name: string): unknown =>
    snapshot.nodes.find((node) => node.kind === "Function" && node.qualifiedName === name)?.attributes["cyclomatic"];

  it("publishes the metric on the snapshot nodes of a full run", async () => {
    const full = await service().runIndexAsync(root);
    expect(metric(full.snapshot, "a")).toBe(1);
    expect(metric(full.snapshot, "b")).toBe(1);
  });

  it("an incremental run after a body edit publishes the new value and still reuses the dependent file", async () => {
    await service().runIndexAsync(root);
    write("a.ts", "export function a(x: number): number {\n  if (x > 0) {\n    return x;\n  }\n  return 0;\n}\n");

    const next = await service().runIncrementalIndexAsync(root, ["src/a.ts"]);

    expect(next.published).toBe(true);
    expect(metric(next.snapshot, "a")).toBe(2);
    expect(metric(next.snapshot, "b")).toBe(1);
    // b.ts imports a.ts, whose public interface is unchanged: its facts are carried over.
    expect(next.cachedFiles ?? 0).toBeGreaterThanOrEqual(1);
  });
});
