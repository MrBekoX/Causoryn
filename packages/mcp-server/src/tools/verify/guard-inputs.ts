import path from "node:path";

import type { SnapshotGraph } from "@causoryn/domain";
import { GraphRepositoryError, type SnapshotRead } from "@causoryn/domain/ports";
import {
  GuardError,
  InMemoryGraphRepository,
  parseArchitectureBaseline,
  parseArchitecturePolicy,
  type ArchitectureBaseline,
  type ArchitecturePolicy,
} from "@causoryn/graph";
import {
  IndexService,
  IndexingError,
  type IndexDiagnostic,
  type InventorySource,
} from "@causoryn/indexing";
import { VerificationError, type VerifyRulesProvenance } from "@causoryn/verification";
import { WORKING_TREE_REF } from "@causoryn/workspace/git";
import {
  readOptionalBoundedTextFile,
  type BoundedTextReadResult,
} from "@causoryn/workspace/io";

import { throwIfCallCancelled } from "../../call-scope.js";
import { createDefaultIndexingAdapters } from "../../composition/index.js";
import { CausorynToolError } from "../../errors.js";
import { graphErrorToToolError } from "../shared/graph-errors.js";
import {
  indexingErrorToToolError,
  type VerificationServiceDeps,
} from "../shared/service-deps.js";
import { readTrustedGitBlob } from "./trusted-git.js";
import { verificationErrorToToolError } from "./verify-schemas.js";

const ARCHITECTURE_POLICY_BLOB_PATH = ".causoryn/architecture.rules.yaml";
const ARCHITECTURE_BASELINE_BLOB_PATH = ".causoryn/architecture.baseline.yaml";

export function rethrowAsToolError(error: unknown, requestId: string): never {
  if (error instanceof VerificationError) {
    throw verificationErrorToToolError(error);
  }
  if (error instanceof IndexingError) {
    throw indexingErrorToToolError(error, requestId);
  }
  if (error instanceof GuardError || error instanceof GraphRepositoryError) {
    throw graphErrorToToolError(error);
  }
  throw error;
}

export function runVerification<T>(work: () => T, requestId: string): T {
  try {
    return work();
  } catch (error) {
    rethrowAsToolError(error, requestId);
  }
}

export interface WorkingTreeProjection {
  readonly snapshot: SnapshotGraph;
  readonly warnings: readonly string[];
  /** Structured diagnostics of the projection run (the contracts check reads its contract codes). */
  readonly diagnostics: readonly IndexDiagnostic[];
  /** Content hash of every inventory file of the projection, by workspace-relative path. */
  readonly fileHashes: ReadonlyMap<string, string>;
}

export async function projectWorkingTree(
  deps: Pick<VerificationServiceDeps, "config" | "policy" | "clock">,
  canonicalRoot: string,
  options: { readonly inventorySource?: InventorySource } = {},
): Promise<WorkingTreeProjection> {
  const scratch = new InMemoryGraphRepository();
  const projectionService = new IndexService({
    workspaceId: deps.config.workspaceId,
    policy: deps.policy,
    repository: scratch,
    adapters: createDefaultIndexingAdapters(),
    clock: deps.clock,
    limits: { maxFiles: deps.config.index.maxFiles },
    // `causoryn check` reads the inventory once for its manifest insights and hands the same
    // entries over, so the workspace is walked a single time; MCP callers pass nothing.
    ...(options.inventorySource === undefined ? {} : { inventorySource: options.inventorySource }),
  });
  // Phase boundaries of the scratch index are the cancellation points: a call
  // cancelled (or out of budget) stops here; the scratch repository is simply
  // dropped, so nothing partial is kept.
  const run = await projectionService.runIndexAsync(canonicalRoot, {
    onProgress: () => {
      throwIfCallCancelled();
    },
  });
  return {
    snapshot: run.snapshot,
    warnings: run.warnings,
    diagnostics: run.diagnostics,
    fileHashes: new Map(
      scratch.listFiles(deps.config.workspaceId).map((file) => [file.relativePath, file.contentHash]),
    ),
  };
}

function readGuardText(
  absolutePath: string,
  maxBytes: number,
): Promise<BoundedTextReadResult> {
  return readOptionalBoundedTextFile(absolutePath, maxBytes);
}

type RulesBlobRead =
  | { readonly status: "ok"; readonly text: string }
  | { readonly status: "missing" }
  | { readonly status: "unreadable" };

/** Architecture rules must fit in one file: a rules blob over the limit is an error, not a fallback. */
async function tryReadTrustedGitBlob(
  canonicalRoot: string,
  ref: string,
  blobPath: string,
  maxBytes: number,
): Promise<RulesBlobRead> {
  const read = await readTrustedGitBlob(canonicalRoot, ref, blobPath, maxBytes);
  if (read.status === "too-large") {
    throw new CausorynToolError(
      "LIMIT_EXCEEDED",
      `${blobPath} at git ref ${ref} exceeds config.maxFileBytes (${String(maxBytes)} bytes)`,
    );
  }
  return read;
}

/**
 * Reads the architecture rules (and baseline) of the already resolved trusted commit; the commit is
 * undefined when the default ref could not be resolved, which falls back to the working tree.
 */
export async function loadGuardInputs(
  deps: VerificationServiceDeps,
  canonicalRoot: string,
  architectureRequested: boolean,
  trustedBaseRef: string,
  refOrigin: NonNullable<VerifyRulesProvenance["refOrigin"]>,
  trustedCommit: string | undefined,
): Promise<{
  readonly guardPolicy: ArchitecturePolicy | undefined;
  readonly guardBaseline: ArchitectureBaseline | undefined;
  readonly warning: string | undefined;
  readonly provenance: VerifyRulesProvenance | undefined;
}> {
  if (!architectureRequested) {
    return {
      guardPolicy: undefined,
      guardBaseline: undefined,
      warning: undefined,
      provenance: undefined,
    };
  }
  const maxBytes = deps.config.maxFileBytes;
  const consultedRef = trustedBaseRef === WORKING_TREE_REF ? undefined : trustedBaseRef;

  let fallbackReason: NonNullable<VerifyRulesProvenance["fallbackReason"]> = "ref-unreadable";
  if (trustedCommit !== undefined) {
    const gitPolicyRead = await tryReadTrustedGitBlob(
      canonicalRoot,
      trustedCommit,
      ARCHITECTURE_POLICY_BLOB_PATH,
      maxBytes,
    );
    if (gitPolicyRead.status === "ok") {
      const gitBaselineRead = await tryReadTrustedGitBlob(
        canonicalRoot,
        trustedCommit,
        ARCHITECTURE_BASELINE_BLOB_PATH,
        maxBytes,
      );
      const policy = parseArchitecturePolicy(gitPolicyRead.text);
      const baseline =
        gitBaselineRead.status === "ok"
          ? parseArchitectureBaseline(gitBaselineRead.text)
          : undefined;
      return {
        guardPolicy: policy,
        guardBaseline: baseline,
        warning: undefined,
        provenance: {
          source: "git-ref",
          ...(consultedRef === undefined ? {} : { ref: consultedRef }),
          commit: trustedCommit,
          refOrigin,
        },
      };
    }
    fallbackReason = gitPolicyRead.status === "missing" ? "rules-not-in-ref" : "ref-unreadable";
  }

  const policyRead = await readGuardText(
    path.join(canonicalRoot, ".causoryn", "architecture.rules.yaml"),
    maxBytes,
  );
  if (policyRead.status === "too-large") {
    throw new CausorynToolError(
      "LIMIT_EXCEEDED",
      `.causoryn/architecture.rules.yaml exceeds config.maxFileBytes (${String(maxBytes)} bytes); reduce the policy file size`,
    );
  }
  if (policyRead.status !== "ok") {
    return {
      guardPolicy: undefined,
      guardBaseline: undefined,
      warning:
        "architecture check could not be evaluated: .causoryn/architecture.rules.yaml was not found in the base commit or workspace root",
      provenance: undefined,
    };
  }
  const baselineRead = await readGuardText(
    path.join(canonicalRoot, ".causoryn", "architecture.baseline.yaml"),
    maxBytes,
  );
  if (baselineRead.status === "too-large") {
    throw new CausorynToolError(
      "LIMIT_EXCEEDED",
      `.causoryn/architecture.baseline.yaml exceeds config.maxFileBytes (${String(maxBytes)} bytes); reduce the baseline file size`,
    );
  }
  const policy = parseArchitecturePolicy(policyRead.text);
  const baseline =
    baselineRead.status === "ok" ? parseArchitectureBaseline(baselineRead.text) : undefined;
  return {
    guardPolicy: policy,
    guardBaseline: baseline,
    warning: undefined,
    provenance: {
      source: "working-tree",
      ...(consultedRef === undefined ? {} : { ref: consultedRef }),
      refOrigin,
      fallbackReason,
    },
  };
}

export function resolveBaseSnapshot(
  deps: VerificationServiceDeps,
  workspaceId: string,
  snapshotId: string,
): SnapshotRead {
  const read = deps.repository.getSnapshot(snapshotId);
  if (read === undefined || read.snapshot.meta.workspaceId !== workspaceId) {
    throw new CausorynToolError(
      "INVALID_REVISION",
      `baseSnapshot could not be resolved: ${snapshotId} — it must be a snapshot ID published for this workspace`,
    );
  }
  return read;
}
