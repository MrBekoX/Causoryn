import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ContractIndexingPort } from "@causoryn/domain/ports";
import { InMemoryGraphRepository } from "@causoryn/graph";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";

import { IndexService } from "../../src/index.js";
import { createTestIndexingAdapters } from "./default-adapters.js";

/**
 * Test workspaces for index-time contract discovery (WP7b): a temporary copy of the read-only
 * `examples/fixture-contract-drift` workspace (OpenAPI v1/v2, AsyncAPI, SQL migrations, JSON
 * Schema, Protobuf and the TypeScript services that produce/consume them), plus a GraphQL SDL
 * file. The example itself is never written to.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
export const CONTRACT_FIXTURE = path.join(REPO_ROOT, "examples", "fixture-contract-drift");

export const GRAPHQL_SDL = [
  "type Query {",
  "  order(id: ID!): Order",
  "}",
  "",
  "type Order {",
  "  id: ID!",
  "  amount: Float!",
  "}",
  "",
].join("\n");

/** Truncated YAML: the discoverer rejects it, the indexing run must survive. */
export const MALFORMED_OPENAPI = "openapi: 3.1.0\npaths: [\n  - /orders\n";

export interface ContractWorkspace {
  readonly root: string;
  write(relativePath: string, content: string): void;
  remove(relativePath: string): void;
  dispose(): void;
}

function ensureParent(root: string, relativePath: string): string {
  const target = path.join(root, ...relativePath.split("/"));
  mkdirSync(path.dirname(target), { recursive: true });
  return target;
}

function workspaceAt(root: string): ContractWorkspace {
  return {
    root,
    write(relativePath, content) {
      writeFileSync(ensureParent(root, relativePath), content, "utf8");
    },
    remove(relativePath) {
      rmSync(path.join(root, ...relativePath.split("/")), { force: true });
    },
    dispose() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** Copy of the contract-drift fixture plus `api/schema.graphql`. */
export function createContractWorkspace(prefix = "causoryn-contract-index-"): ContractWorkspace {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  cpSync(CONTRACT_FIXTURE, root, { recursive: true });
  const workspace = workspaceAt(root);
  workspace.write("api/schema.graphql", GRAPHQL_SDL);
  return workspace;
}

/** Empty temporary workspace (spec-only and edge-case tests). */
export function createEmptyWorkspace(prefix = "causoryn-contract-spec-only-"): ContractWorkspace {
  return workspaceAt(mkdtempSync(path.join(tmpdir(), prefix)));
}

export const FIXED_CLOCK = (): string => "2026-12-05T00:00:00.000Z";

export function createContractIndexService(
  root: string,
  repository: InMemoryGraphRepository = new InMemoryGraphRepository(),
  workspaceId = "ws-contract-index",
  contracts?: ContractIndexingPort,
): IndexService {
  const adapters = createTestIndexingAdapters();
  return new IndexService({
    workspaceId,
    policy: WorkspaceAccessPolicy.create({ allowRoots: [root] }),
    repository,
    // A stub `contracts` port exercises the layer's failure, notes and truncation reporting.
    adapters: contracts === undefined ? adapters : { ...adapters, contracts },
    clock: FIXED_CLOCK,
    limits: { maxFiles: 500 },
  });
}
