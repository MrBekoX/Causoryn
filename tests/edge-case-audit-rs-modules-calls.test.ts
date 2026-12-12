/**
 * Spec-grounded edge-case mock project tests for Rust module tree, `use`/paths,
 * `cfg`/`cfg_attr`, `debug_assert!`, `if cfg!(...)`, `match` guards (A-05),
 * `super::`/`self::`/`Self::` calls, `type`/`union`, traits/`dyn` dispatch,
 * macros, and documented non-goals (Causoryn 0.6.0 audit).
 *
 * HOST CAVEAT: Runs only when a fingerprint-verified current 0.6.0 `causoryn-rust-worker`
 * binary is present or can be built via `cargo build --locked --offline`. Never runs
 * against stale pre-0.6.0 binaries on disk.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import type { GraphEdge, GraphNode, SnapshotGraph } from "@causoryn/domain";
import { InMemoryGraphRepository } from "@causoryn/graph";
import { IndexService } from "@causoryn/indexing";
import { createDefaultIndexingAdapters } from "@causoryn/mcp-server";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";
import {
  computeRustWorkerSourceFingerprint,
  defaultWritableRustTargetDir,
  verifyRustWorkerBinaryIntegrity,
} from "../adapters/rust/src/analyzer.js";
import { buildToolEnv, CARGO_ENV_ALLOWLIST, isCargoAvailable, resolveCargoHomeDir } from "../adapters/rust/src/cargo.js";
import {
  WORKER_BINARY_NAME,
  WORKER_DIR_RELATIVE_PATH,
  WORKER_MANIFEST_RELATIVE_PATH,
} from "../adapters/rust/src/types.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUST_MANIFEST = path.join(REPO_ROOT, WORKER_MANIFEST_RELATIVE_PATH);
const REPO_WORKER_DIR = path.join(REPO_ROOT, WORKER_DIR_RELATIVE_PATH);
const CACHE_WORKER_DIR = path.join(defaultWritableRustTargetDir(), "debug");

function probeCurrentRustWorker(): { readonly ready: boolean; readonly workerDir: string; readonly reason: string } {
  const fingerprint = computeRustWorkerSourceFingerprint(RUST_MANIFEST);
  if (fingerprint !== null) {
    for (const dir of [REPO_WORKER_DIR, CACHE_WORKER_DIR]) {
      const bin = path.join(dir, WORKER_BINARY_NAME);
      if (existsSync(bin) && verifyRustWorkerBinaryIntegrity(bin, fingerprint).valid) {
        return { ready: true, workerDir: dir, reason: "" };
      }
    }
  }
  if (!isCargoAvailable()) {
    return { ready: false, workerDir: "", reason: "NOT RUN (cargo toolchain unavailable)" };
  }
  const offline = spawnSync("cargo", ["build", "--manifest-path", RUST_MANIFEST, "--locked", "--offline"], {
    cwd: path.dirname(RUST_MANIFEST),
    encoding: "utf8",
    shell: false,
    timeout: 120_000,
    env: buildToolEnv(CARGO_ENV_ALLOWLIST, resolveCargoHomeDir()),
  });
  const builtBin = path.join(REPO_WORKER_DIR, WORKER_BINARY_NAME);
  if (offline.status === 0 && existsSync(builtBin)) {
    return { ready: true, workerDir: REPO_WORKER_DIR, reason: "" };
  }
  const detail = (offline.stderr || offline.stdout || "offline cargo build failed").trim().slice(0, 220);
  return {
    ready: false,
    workerDir: "",
    reason: `NOT RUN (host cannot build current 0.6.0 rust-worker offline; stale binaries rejected): ${detail}`,
  };
}

const rustProbe = probeCurrentRustWorker();
if (!rustProbe.ready) {
  console.error(`[edge-case-audit-rs-modules-calls] ${rustProbe.reason}`);
}

const tempRoots: string[] = [];

afterAll(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

async function indexRustProject(
  files: Readonly<Record<string, string>>,
): Promise<{
  readonly snapshot: SnapshotGraph;
  readonly warnings: readonly string[];
  readonly diagnostics: readonly { readonly code: string; readonly relativePath: string; readonly message: string }[];
}> {
  const root = mkdtempSync(path.join(os.tmpdir(), "causoryn-audit-rs-mc-"));
  tempRoots.push(root);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(root, ...relPath.split("/"));
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
  }
  const service = new IndexService({
    workspaceId: "ws-audit-rs-mc",
    policy: WorkspaceAccessPolicy.create({ allowRoots: [root] }),
    repository: new InMemoryGraphRepository(),
    adapters: createDefaultIndexingAdapters(),
    clock: () => "2026-12-11T00:00:00.000Z",
    limits: { maxFiles: 2_000 },
    rust: { workerDir: rustProbe.workerDir },
  });
  const result = await service.runIndexAsync(root);
  return { snapshot: result.snapshot, warnings: result.warnings, diagnostics: result.diagnostics };
}

function edgesByName(
  snapshot: SnapshotGraph,
  kind: GraphEdge["kind"],
  fromQn: string,
  toQn?: string,
): Array<{ readonly edge: GraphEdge; readonly from: GraphNode; readonly to: GraphNode }> {
  const nodeById = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const matches: Array<{ readonly edge: GraphEdge; readonly from: GraphNode; readonly to: GraphNode }> = [];
  for (const edge of snapshot.edges) {
    if (edge.kind !== kind) continue;
    const from = nodeById.get(edge.from);
    const to = nodeById.get(edge.to);
    if (from === undefined || to === undefined) continue;
    if (from.qualifiedName !== fromQn) continue;
    if (toQn !== undefined && to.qualifiedName !== toQn) continue;
    matches.push({ edge, from, to });
  }
  return matches;
}

describe.skipIf(!rustProbe.ready)(
  "Rust edge-case audit: module tree, cfg/debug_assert, match guards, paths, traits",
  { timeout: 180_000 },
  () => {
    /**
     * RS-02 — Calls inside debug_assert! and if cfg!(...) falsely emitted as verified
     * Spec: https://doc.rust-lang.org/std/macro.debug_assert.html
     *       https://doc.rust-lang.org/reference/conditional-compilation.html#the-cfg-macro
     */
    it.todo(
      "GAP (deferred, Rust worker not changed in this audit; cargo cannot build on the audit host): RS-02 caps calls inside debug_assert! and `if cfg!(windows)` to heuristic, never verified (expect 1 heuristic CALLS edge each for crate::process -> crate::check_invariant and crate::windows_only)",
    );

    /**
     * RS-04a — ModuleTree `use` bindings and crate-qualified paths ignored by call_paths.rs
     * Spec: https://doc.rust-lang.org/reference/items/use-declarations.html
     *       https://doc.rust-lang.org/reference/paths.html
     */
    it.todo(
      "GAP (deferred, Rust worker not changed in this audit; cargo cannot build on the audit host): RS-04a uses ModuleTree `use` bindings to resolve `run()` and exact `crate::a::run()` to crate::a::run instead of unresolved `run`",
    );

    /**
     * RS-04b — Item::Type (type aliases) and Item::Union silently skipped by declarations.rs
     * Spec: https://doc.rust-lang.org/reference/items/type-aliases.html
     *       https://doc.rust-lang.org/reference/items/unions.html
     */
    it.todo(
      "GAP (deferred, Rust worker not changed in this audit; cargo cannot build on the audit host): RS-04b emits declaration nodes for Rust `pub type OrderId` (Type) and `pub union RawValue` (Class/Type)",
    );

    /**
     * RS-06 (extra edge case) — Idiomatic `super::f()`, `self::f()`, and `Self::new()` calls
     * Spec: https://doc.rust-lang.org/reference/paths.html
     * Source: native/rust-worker/src/analyzer/call_paths.rs:140-156
     */
    it.todo(
      "GAP (deferred, Rust worker not changed in this audit; cargo cannot build on the audit host): RS-06 resolves `Self::new()` (-> CALLS crate::calc::Order::new), `super::add(1, 2)` in #[cfg(test)] (-> TESTS crate::calc::add), and `self::local()` (-> CALLS crate::calc::tests::local) instead of unresolved UnknownExternal",
    );

    /**
     * RS-07 (audit A-05) — CallVisitor::visit_arm drops `arm.guard` expressions
     * Spec: https://doc.rust-lang.org/reference/expressions/match-expr.html
     * Source: native/rust-worker/src/analyzer/calls.rs:540-549
     */
    it.todo(
      "GAP (deferred, Rust worker not changed in this audit; cargo cannot build on the audit host): RS-07 visits Rust `match` arm guards for verified CALLS/TESTS (crate::classify -> crate::check) and cyclomatic complexity (1 + non-wildcard arm + guard + && = 4)",
    );

    /**
     * RS-08 (regression) — Module tree (`mod`/`use`/`#[path]`), `#[cfg]` gates,
     * exhaustive `#[cfg(a)]`/`#[cfg(not(a))]`, local shadowing, `IMPLEMENTS`, `INHERITS`,
     * and cyclomatic complexity excluding `?` (XL-01 Rust)
     */
    it("RS-08 resolves module tree IMPORTS, IMPLEMENTS/INHERITS, cfg gates, shadowing, and cyclomatic complexity", async () => {
      const { snapshot } = await indexRustProject({
        "src/lib.rs": [
          "pub mod store;",
          '#[path = "extra_mod.rs"]',
          "pub mod extra;",
          "use crate::store::Store;",
          "",
          "pub trait Base {}",
          "pub trait Extended: Base {}",
          "pub struct Mem;",
          "impl Store for Mem {}",
          "",
          "#[cfg(unix)]",
          "fn sys_call() {}",
          "#[cfg(not(unix))]",
          "fn sys_call() {}",
          "",
          "#[cfg(feature = \"extra\")]",
          "fn feat_only() {}",
          "",
          "pub fn entry(flag: bool) -> Result<(), ()> {",
          "    sys_call();",
          "    #[cfg(feature = \"extra\")]",
          "    feat_only();",
          "    let shadowed = || {};",
          "    shadowed();",
          "    if flag { Err(())?; }",
          "    Ok(())",
          "}",
          "fn shadowed() {}",
          "",
        ].join("\n"),
        "src/store.rs": "pub trait Store {}\n",
        "src/extra_mod.rs": "pub fn extra_fn() {}\n",
      });

      expect(edgesByName(snapshot, "IMPORTS", "src/lib.rs", "src/store.rs")[0]?.edge.resolution).toBe("verified");
      expect(edgesByName(snapshot, "IMPORTS", "src/lib.rs", "src/extra_mod.rs")[0]?.edge.resolution).toBe("verified");
      expect(edgesByName(snapshot, "INHERITS", "crate::Extended", "crate::Base")[0]?.edge.resolution).toBe("verified");
      expect(edgesByName(snapshot, "IMPLEMENTS", "crate::Mem", "crate::store::Store")[0]?.edge.resolution).toBe("verified");
      expect(edgesByName(snapshot, "CALLS", "crate::entry", "crate::sys_call")[0]?.edge.resolution).toBe("verified");
      expect(edgesByName(snapshot, "CALLS", "crate::entry", "crate::feat_only")[0]?.edge.resolution).toBe("heuristic");
      expect(edgesByName(snapshot, "CALLS", "crate::entry", "crate::shadowed")).toEqual([]);

      // Cyclomatic of entry: 1 + if = 2 (`?` operator is documented non-goal / excluded)
      const entryNode = snapshot.nodes.find((node) => node.qualifiedName === "crate::entry");
      expect(entryNode?.attributes["cyclomatic"]).toBe(2);
    });

    /**
     * RS-05 — Documented intentional non-goals: trait method dispatch (`&dyn Store`),
     * macro-defined items (`MACRO_ITEM_SKIPPED`), `pub use` re-exports, `#[derive]`
     * Spec: https://doc.rust-lang.org/reference/expressions/method-call-expr.html
     * Paper: Li et al. RUPTA (ACM CC 2024) https://doi.org/10.1145/3640537.3641574
     */
    it("NON-GOAL: RS-05 degrades trait dispatch on &dyn Store to unresolved with candidates and flags macro items", async () => {
      const { snapshot, diagnostics } = await indexRustProject({
        "src/lib.rs": [
          "macro_rules! make_fn { () => { pub fn generated() {} }; }",
          "make_fn!();",
          "",
          "pub trait Store { fn save(&self); }",
          "#[derive(Debug)]",
          "pub struct MemStore;",
          "impl Store for MemStore { fn save(&self) {} }",
          "",
          "pub fn run(s: &dyn Store) { s.save(); }",
          "",
        ].join("\n"),
      });

      const dynCall = edgesByName(snapshot, "CALLS", "crate::run", "save");
      expect(dynCall).toHaveLength(1);
      expect(dynCall[0]?.edge.resolution).toBe("unresolved");
      expect(dynCall[0]?.edge.ambiguity?.candidates).toEqual([
        "crate::MemStore::save",
        "crate::Store::save",
      ]);
      expect(diagnostics.some((diag) => diag.code === "MACRO_ITEM_SKIPPED")).toBe(true);
    });
  },
);
