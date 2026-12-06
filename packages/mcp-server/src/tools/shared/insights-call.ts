import { throwIfCallCancelled } from "../../call-scope.js";
import { buildEnvelope, type Envelope } from "../../envelope.js";
import { coverageOf, envelopeStatusOf, staleWarningOf } from "./coverage.js";
import { guardModeParameters, type ModeParameterTable } from "./mode-parameters.js";
import { requireAuthorizedWorkspace, requireSnapshot, type ServiceDeps } from "./service-deps.js";

/**
 * The scaffolding both insights tools (`causoryn_insights`, `causoryn_git_insights`)
 * share: what is checked before any work starts, and the envelope every result is
 * wrapped in. A change to either is made here once.
 */

/** What a handler knows once its call is admitted. */
export interface InsightsCallBase<Input> {
  readonly deps: ServiceDeps;
  readonly requestId: string;
  readonly workspaceId: string;
  /** Canonical root of the authorized workspace. */
  readonly root: string;
  readonly read: ReturnType<typeof requireSnapshot>;
  readonly input: Input;
}

/**
 * Call-scope checkpoint, the cross-mode parameter guard, workspace authorization and the
 * latest published snapshot, in that order, with a second checkpoint before the work.
 */
export function prepareInsightsCall<
  Mode extends string,
  Input extends { readonly mode: Mode; readonly workspaceId?: string | undefined },
>(
  toolName: string,
  deps: ServiceDeps,
  requestId: string,
  input: Input,
  parameters: ModeParameterTable<Mode>,
): InsightsCallBase<Input> {
  throwIfCallCancelled();
  guardModeParameters(toolName, input.mode, input, parameters);
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  const root = requireAuthorizedWorkspace(deps, workspaceId);
  const read = requireSnapshot(deps, workspaceId);
  throwIfCallCancelled();
  return { deps, requestId, workspaceId, root, read, input };
}

/**
 * The envelope of a result: snapshot id, coverage, the stale and partial-snapshot
 * warnings first, then the tool's own. `incompleteInput` forces `partial` when the tool
 * had to leave part of its input (a manifest) unread.
 */
export function finishInsightsEnvelope(
  call: InsightsCallBase<unknown>,
  data: unknown,
  warnings: readonly string[],
  incompleteInput = false,
): Envelope {
  return buildEnvelope({
    requestId: call.requestId,
    workspaceId: call.workspaceId,
    snapshotId: call.read.snapshot.meta.id,
    status: incompleteInput ? "partial" : envelopeStatusOf(call.read),
    coverage: coverageOf(call.read.snapshot),
    warnings: [...staleWarningOf(call.read), ...warnings],
    data,
  });
}
