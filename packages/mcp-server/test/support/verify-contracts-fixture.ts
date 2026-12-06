import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, expect, vi } from "vitest";

import {
  VerifyChangeDataSchema,
  VerifyChangeInputSchema,
  createCausorynContext,
  verifyChangeTool,
} from "../../src/index.js";
import type { CausorynContext } from "../../src/index.js";

/**
 * Shared fixture of the verify_change contracts integration tests: a real git repository with one
 * OpenAPI spec and the service that registers its routes, indexed by a real context. Every test builds
 * its own repository under a realpath'd temp root and the cleanup is registered once per test file.
 */

export const FIXED_NOW = "2026-12-06T09:00:00.000Z";
export const fixedClock = (): string => FIXED_NOW;

const roots: string[] = [];
const contexts: CausorynContext[] = [];

/** Call once at the top level of a test file: closes contexts and removes the temp roots after each test. */
export function registerFixtureCleanup(): void {
  afterEach(() => {
    vi.restoreAllMocks();
    while (contexts.length > 0) contexts.pop()?.close();
    while (roots.length > 0) {
      rmSync(roots.pop() as string, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
}

export function makeRoot(label: string): string {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), `causoryn-vc-${label}-`)));
  roots.push(root);
  return root;
}

export function git(cwd: string, args: readonly string[]): string {
  return execFileSync(
    "git",
    ["-C", cwd, "-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", ...args],
    {
      shell: false,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test Bot",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test Bot",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    },
  ).trim();
}

export function commitAll(root: string, message = "fixture"): void {
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", message]);
}

export const SPEC_PATH = "specs/orders.yaml";
export const SERVICE_PATH = "src/orders-service.ts";

export function openApi(options: {
  readonly orderRequired?: string;
  readonly orderProperties?: string;
  readonly requestRequired?: string;
  readonly requestExtra?: string;
  readonly title?: string;
} = {}): string {
  const {
    orderRequired = "[id, amount, currency]",
    orderProperties = "        id:\n          type: string\n        amount:\n          type: number\n        currency:\n          type: string\n",
    requestRequired = "[amount, currency]",
    requestExtra = "",
    title = "Orders Public API",
  } = options;
  return `openapi: 3.1.0
info:
  title: ${title}
  version: 1.0.0
paths:
  /orders:
    post:
      operationId: createOrder
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: "#/components/schemas/CreateOrderInput"
      responses:
        "201":
          description: created
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/Order"
  /orders/{orderId}:
    get:
      operationId: getOrder
      parameters:
        - name: orderId
          in: path
          required: true
          schema:
            type: string
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/Order"
components:
  schemas:
    CreateOrderInput:
      type: object
      required: ${requestRequired}
      properties:
        amount:
          type: number
        currency:
          type: string
${requestExtra}    Order:
      type: object
      required: ${orderRequired}
      properties:
${orderProperties}`;
}

/** A required property of the Order response is removed: a breaking candidate. */
export const SPEC_BREAKING = openApi({
  orderRequired: "[id, amount]",
  orderProperties: "        id:\n          type: string\n        amount:\n          type: number\n",
});

/** The request's `currency` becomes optional and the title changes: backward-safe. */
export const SPEC_SAFE = openApi({
  requestRequired: "[amount]",
  title: "Orders Public API (edited)",
});

export const SERVICE_TS = `export interface Router {
  post(route: string, handler: () => void): void;
  get(route: string, handler: () => void): void;
}

export function registerOrdersApi(router: Router): void {
  router.post("/orders", createOrderHandler);
  router.get("/orders/:orderId", getOrderHandler);
}

function createOrderHandler(): void {
  // body is intentionally empty
}

function getOrderHandler(): void {
  // body is intentionally empty
}
`;

/** The OpenAPI fixture re-targeted at another route family, so several specs never share a contract. */
export function openApiFor(family: string, options: Parameters<typeof openApi>[0] = {}): string {
  return openApi(options)
    .replaceAll("/orders", `/${family}`)
    .replaceAll("createOrder", `create${family}`)
    .replaceAll("getOrder", `get${family}`);
}

export interface Fixture {
  readonly root: string;
  readonly context: CausorynContext;
  readonly baseSnapshotId: string;
}

export function writeFile(root: string, relativePath: string, text: string): void {
  const full = path.join(root, ...relativePath.split("/"));
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, text, "utf8");
}

export function openContext(root: string): CausorynContext {
  const context = createCausorynContext(
    { workspaceId: "default", allowRoots: [root], autoIndex: true },
    { clock: fixedClock },
  );
  contexts.push(context);
  return context;
}

/** The id of the latest published snapshot (the one `openContext` just indexed). */
export function latestSnapshotId(context: CausorynContext): string {
  const latest = context.repository.getLatestPublished("default");
  expect(latest, "auto index must publish a snapshot").toBeDefined();
  return latest?.snapshot.meta.id as string;
}

/** Builds the workspace, optionally commits it, indexes it and returns the base snapshot id. */
export function setup(
  label: string,
  files: Readonly<Record<string, string>>,
  options: { readonly commit?: boolean } = {},
): Fixture {
  const root = makeRoot(label);
  for (const [relativePath, text] of Object.entries(files)) writeFile(root, relativePath, text);
  if (options.commit !== false) {
    git(root, ["init", "-q"]);
    commitAll(root);
  }
  const context = openContext(root);
  return { root, context, baseSnapshotId: latestSnapshotId(context) };
}

export type VerifyCheckNameForTest = "architecture" | "contracts" | "graph-diff" | "test-plan";

export async function verifyContracts(
  fixture: Fixture,
  extra: {
    readonly checks?: readonly VerifyCheckNameForTest[];
    readonly baseRef?: string;
    /**
     * A truncated index or a spec the index rejected publishes a partial snapshot, so the envelope itself is
     * partial. "any" for a case where the envelope status is not what the test is about.
     */
    readonly envelopeStatus?: "ok" | "partial" | "any";
  } = {},
) {
  const envelope = await verifyChangeTool(
    fixture.context,
    "req-vc",
    VerifyChangeInputSchema.parse({
      baseSnapshot: fixture.baseSnapshotId,
      checks: extra.checks ?? ["contracts"],
      ...(extra.baseRef === undefined ? {} : { baseRef: extra.baseRef }),
    }),
  );
  if (extra.envelopeStatus !== "any") expect(envelope.status).toBe(extra.envelopeStatus ?? "ok");
  return { envelope, data: VerifyChangeDataSchema.parse(envelope.data) };
}

export const BASE_FILES = { [SPEC_PATH]: openApi(), [SERVICE_PATH]: SERVICE_TS } as const;
