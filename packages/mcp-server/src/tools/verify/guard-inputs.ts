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
import { IndexService, IndexingError, type InventorySource } from "@causoryn/indexing";
import { VerificationError, type VerifyRulesProvenance } from "@causoryn/verification";
import {
  assertValidGitRef,
  readGitBlob,
  resolveGitCommitRef,
  WORKING_TREE_REF,
} from "@causoryn/workspace/git";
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

export async function projectWorkingTree(
  deps: Pick<VerificationServiceDeps, "config" | "policy" | "clock">,
  canonicalRoot: string,
  options: { readonly inventorySource?: InventorySource } = {},
): Promise<{ readonly snapshot: SnapshotGraph; readonly warnings: readonly string[] }> {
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
  return { snapshot: run.snapshot, warnings: run.warnings };
}

function readGuardText(
  absolutePath: string,
  maxBytes: number,
): Promise<BoundedTextReadResult> {
  return readOptionalBoundedTextFile(absolutePath, maxBytes);
}

type TrustedGitBlobRead =
  | { readonly status: "ok"; readonly text: string }
  | { readonly status: "missing" }
  | { readonly status: "unreadable" };

async function tryReadTrustedGitBlob(
  canonicalRoot: string,
  ref: string,
  blobPath: string,
  maxBytes: number,
): Promise<TrustedGitBlobRead> {
  try {
    const text = await readGitBlob(canonicalRoot, ref, blobPath, {
      maxBufferBytes: maxBytes,
    });
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > maxBytes) {
      throw new CausorynToolError(
        "LIMIT_EXCEEDED",
        `${blobPath} at git ref ${ref} exceeds config.maxFileBytes (${String(maxBytes)} bytes)`,
      );
    }
    return { status: "ok", text };
  } catch (error) {
    if (error instanceof CausorynToolError) throw error;
    if (error instanceof GraphRepositoryError) {
      if (/maxBuffer/i.test(error.message)) {
        throw new CausorynToolError(
          "LIMIT_EXCEEDED",
          `${blobPath} at git ref ${ref} exceeds config.maxFileBytes (${String(maxBytes)} bytes)`,
        );
      }
      if (error.code === "compare/blob-not-found") {
        return { status: "missing" };
      }
      if (
        error.code === "compare/ref-not-found" ||
        error.code === "compare/git-unavailable" ||
        error.code === "compare/git-command-failed"
      ) {
        return { status: "unreadable" };
      }
    }
    throw error;
  }
}

export async function loadGuardInputs(
  deps: VerificationServiceDeps,
  canonicalRoot: string,
  architectureRequested: boolean,
  trustedBaseRef: string,
  refOrigin: NonNullable<VerifyRulesProvenance["refOrigin"]>,
  explicitBaseRef: string | undefined,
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
  let trustedCommit: string | undefined;
  if (explicitBaseRef !== undefined) {
    if (explicitBaseRef === WORKING_TREE_REF) {
      throw new CausorynToolError(
        "INVALID_ARGUMENT",
        "baseRef must be a git commit, branch, or tag ref (working-tree cannot be used as a trusted base ref)",
      );
    }
    assertValidGitRef(explicitBaseRef);
    try {
      trustedCommit = await resolveGitCommitRef(canonicalRoot, explicitBaseRef);
    } catch (error) {
      if (error instanceof GraphRepositoryError) {
        throw graphErrorToToolError(error);
      }
      throw error;
    }
  } else if (trustedBaseRef !== WORKING_TREE_REF) {
    try {
      assertValidGitRef(trustedBaseRef);
      trustedCommit = await resolveGitCommitRef(canonicalRoot, trustedBaseRef);
    } catch (error) {
      if (!(error instanceof GraphRepositoryError)) throw error;
      trustedCommit = undefined;
    }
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
