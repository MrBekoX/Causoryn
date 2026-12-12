/**
 * Spec-grounded edge-case mock project tests for Rust web routes
 * (Axum 0.7/0.8 Router::route, Actix-Web #[get]/web::scope/#[scope]/web::resource,
 * Rocket mount/routes![]) and Rust test discovery (Cargo.toml test=false/harness=false/
 * autotests=false, #[cfg_attr(..., test)], #[test]/#[tokio::test]/#[cfg(test)])
 * (Causoryn 0.6.0 audit).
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
  console.error(`[edge-case-audit-rs-routes-tests] ${rustProbe.reason}`);
}

const tempRoots: string[] = [];

afterAll(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

async function indexRustProject(
  files: Readonly<Record<string, string>>,
): Promise<{ readonly snapshot: SnapshotGraph; readonly warnings: readonly string[] }> {
  const root = mkdtempSync(path.join(os.tmpdir(), "causoryn-audit-rs-rt-"));
  tempRoots.push(root);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(root, ...relPath.split("/"));
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
  }
  const service = new IndexService({
    workspaceId: "ws-audit-rs-rt",
    policy: WorkspaceAccessPolicy.create({ allowRoots: [root] }),
    repository: new InMemoryGraphRepository(),
    adapters: createDefaultIndexingAdapters(),
    clock: () => "2026-12-11T00:00:00.000Z",
    limits: { maxFiles: 2_000 },
    rust: { workerDir: rustProbe.workerDir },
  });
  const result = await service.runIndexAsync(root);
  return { snapshot: result.snapshot, warnings: result.warnings };
}

function edgesByName(
  snapshot: SnapshotGraph,
  kind: GraphEdge["kind"],
  fromQn?: string,
  toQn?: string,
): Array<{ readonly edge: GraphEdge; readonly from: GraphNode; readonly to: GraphNode }> {
  const nodeById = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const matches: Array<{ readonly edge: GraphEdge; readonly from: GraphNode; readonly to: GraphNode }> = [];
  for (const edge of snapshot.edges) {
    if (edge.kind !== kind) continue;
    const from = nodeById.get(edge.from);
    const to = nodeById.get(edge.to);
    if (from === undefined || to === undefined) continue;
    if (fromQn !== undefined && from.qualifiedName !== fromQn) continue;
    if (toQn !== undefined && to.qualifiedName !== toQn) continue;
    matches.push({ edge, from, to });
  }
  return matches;
}

describe.skipIf(!rustProbe.ready)(
  "Rust edge-case audit: Axum/Actix/Rocket routes and Cargo test discovery",
  { timeout: 180_000 },
  () => {
    /**
     * RS-01a — Axum 0.7/0.8 programmatic Router::route / .nest / .merge completely unsupported
     * Spec: https://docs.rs/axum/latest/axum/struct.Router.html
     *       https://tokio.rs/blog/2025-01-01-announcing-axum-0-8-0
     */
    it.todo(
      "GAP (deferred, Rust worker not changed in this audit; cargo cannot build on the audit host): RS-01a models Axum 0.8 programmatic Router::route/.nest/.merge (ROUTES_TO GET /api/orders/{id} -> crate::get_order and GET /health -> crate::health) or emits an explicit unmodeled-framework warning",
    );

    /**
     * RS-01b (extra edge case) — Actix-Web programmatic `web::resource("/items").route(web::get().to(list))`
     * Spec: https://docs.rs/actix-web/latest/actix_web/
     */
    it.todo(
      "GAP (deferred, Rust worker not changed in this audit; cargo cannot build on the audit host): RS-01b models Actix-Web programmatic web::resource('/items').route(web::get().to(list_items)) (ROUTES_TO GET /items -> crate::list_items) or emits an explicit warning",
    );

    /**
     * RS-03a — Cargo.toml `test = false`, `harness = false`, `autotests = false` ignored
     * Spec: https://doc.rust-lang.org/cargo/reference/cargo-targets.html
     */
    it.todo(
      "GAP (deferred, Rust worker not changed in this audit; cargo cannot build on the audit host): RS-03a honors Cargo.toml test=false (src/main.rs), autotests=false (tests/manual.rs), and harness=false (tests/custom_harness.rs) so none emit verified Test nodes",
    );

    /**
     * RS-03b — `#[cfg_attr(not(miri), test)]` and `#[core::prelude::v1::test]` silently missed
     * Spec: https://doc.rust-lang.org/reference/conditional-compilation.html
     * Source: native/rust-worker/src/analyzer/testfns.rs:20-36
     */
    it.todo(
      "GAP (deferred, Rust worker not changed in this audit; cargo cannot build on the audit host): RS-03b recognizes #[core::prelude::v1::test] as a Test node (crate::prelude_path_test) and warns RUST_TEST_NOT_COLLECTED on #[cfg_attr(not(miri), test)] (conditional_test)",
    );

    /**
     * RS-09 (regression) — Actix-Web #[get] + web::scope + #[scope] module prefix,
     * Rocket mount + routes![] + query strip, and #[test]/#[tokio::test]/#[cfg(test)]/examples exclusion
     */
    it("RS-09 resolves Actix-Web/Rocket attribute routes and standard #[test]/#[tokio::test]/examples exclusions", async () => {
      const { snapshot, warnings } = await indexRustProject({
        "src/lib.rs": [
          "use actix_web::{get, web, App};",
          "",
          '#[get("/orders")]',
          "pub async fn list_orders() {}",
          "",
          '#[actix_web::scope("/v1")]',
          "pub mod api {",
          '    #[get("/users")]',
          "    pub async fn list_users() {}",
          '    #[actix_web::get("/raw")]',
          "    pub async fn raw_users() {}",
          "}",
          "",
          "pub fn actix_app() {",
          "    let _ = App::new()",
          '        .service(web::scope("/api").service(list_orders))',
          "        .service(api::list_users)",
          "        .service(api::raw_users);",
          "}",
          "",
          '#[rocket::get("/items?<page>")]',
          "pub fn rocket_items() {}",
          "",
          "pub fn rocket_app() {",
          '    let _ = rocket::build().mount("/r/", rocket::routes![rocket_items]);',
          "}",
          "",
          "pub fn core_helper() {}",
          "",
          "#[cfg(test)]",
          "mod tests {",
          "    use crate::core_helper;",
          "    #[test]",
          "    fn unit_ok() { core_helper(); }",
          "    #[tokio::test]",
          "    async fn async_ok() { core_helper(); }",
          '    #[cfg(feature = "slow")]',
          "    #[test]",
          "    fn gated_slow() {}",
          "}",
          "",
        ].join("\n"),
        "examples/demo.rs": [
          "#[test]",
          "fn example_not_collected() {}",
          "fn main() {}",
          "",
        ].join("\n"),
      });

      expect(
        edgesByName(snapshot, "ROUTES_TO", "GET /api/orders", "crate::list_orders")[0]?.edge
          .resolution,
      ).toBe("verified");
      expect(
        edgesByName(snapshot, "ROUTES_TO", "GET /v1/users", "crate::api::list_users")[0]?.edge
          .resolution,
      ).toBe("verified");
      // Qualified `#[actix_web::get]` is NOT rewritten by `#[scope]`
      expect(
        edgesByName(snapshot, "ROUTES_TO", "GET /raw", "crate::api::raw_users")[0]?.edge.resolution,
      ).toBe("verified");
      // Rocket joins base and strips query string `?<page>`
      expect(
        edgesByName(snapshot, "ROUTES_TO", "GET /r/items", "crate::rocket_items")[0]?.edge
          .resolution,
      ).toBe("verified");

      const testQns = new Set(
        snapshot.nodes.filter((node) => node.kind === "Test").map((node) => node.qualifiedName),
      );
      expect(testQns.has("crate::tests::unit_ok")).toBe(true);
      expect(testQns.has("crate::tests::async_ok")).toBe(true);
      expect(testQns.has("crate::tests::gated_slow")).toBe(false);
      expect(testQns.has("crate::examples::demo::example_not_collected")).toBe(false);
      expect(warnings.some((warning) => warning.includes("RUST_TEST_NOT_COLLECTED"))).toBe(true);
    });
  },
);
