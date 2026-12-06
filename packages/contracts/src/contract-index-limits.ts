import type { ContractIndexLimits } from "@causoryn/domain/ports";

/**
 * Caps of one index-time contract discovery run (WP7b). They bound the work and the size of the
 * snapshot contribution; anything beyond them is dropped deterministically (higher-value items
 * first: earlier paths, contracts that have edges, verified before heuristic edges) and reported
 * by one `contracts/index-truncated` diagnostic after the last phase (the K-036 pattern of the
 * sidecar workers).
 *
 * `maxSpecWork` counts what the spec readers PRODUCED (contracts + their properties + notes) over
 * all files, and a file that is rejected counts 1, so it bounds the size of the discovered output,
 * not the time spent reading it. The parse time itself (YAML/JSON, SQL, protobuf, GraphQL) is NOT
 * charged to this budget: it is bounded linearly by the input caps above (`maxSpecFiles` files and
 * `maxSpecBytes` bytes of spec text, each file also under the per-file quotas of
 * `parse-safety.ts`), and every spec file is parsed once.
 *
 * Measured worst case (review R3-SEC-2), on one developer laptop (Intel i7-10750H, Node 24), through
 * `indexContracts` with eight ~1 MiB files, i.e. the 8 MiB byte cap:
 * - eight files that look like OpenAPI (first line `openapi: 3.0.0`) and then hold a flow sequence
 *   of about 500k ints or 250k `[1],` items are only rejected AFTER the parse (`contracts/limit-exceeded`):
 *   about 26 s, roughly 3.3 s per MiB (a flow sequence of `{},` about 20 s);
 * - eight files of dense VALID OpenAPI (~22,000 one-line operations each) about 11.5 s (1.45 s per MiB).
 * A slower or busy machine scales these linearly (a reviewer measured 42 s for the first shape).
 * The contract layer is derived data and runs again on every index build, incremental ones
 * included, so a repository that holds such files pays this on every build. Charging bytes to the
 * work budget or counting structure before the parse would cut it, but either could reject valid
 * large specs, so the budget deliberately stays output-based.
 */
export const DEFAULT_CONTRACT_INDEX_LIMITS: ContractIndexLimits = {
  maxSpecFiles: 200,
  maxSpecBytes: 8 * 1024 * 1024,
  maxSpecWork: 400_000,
  maxContracts: 2000,
  maxAnchors: 20_000,
  maxEdges: 5000,
};

/** Defaults overridden by the caller's positive integers; anything else keeps the default. */
export function resolveContractIndexLimits(
  overrides: Partial<ContractIndexLimits> | undefined,
): ContractIndexLimits {
  const pick = (value: number | undefined, fallback: number): number =>
    value !== undefined && Number.isInteger(value) && value >= 0 ? value : fallback;
  const defaults = DEFAULT_CONTRACT_INDEX_LIMITS;
  return {
    maxSpecFiles: pick(overrides?.maxSpecFiles, defaults.maxSpecFiles),
    maxSpecBytes: pick(overrides?.maxSpecBytes, defaults.maxSpecBytes),
    maxSpecWork: pick(overrides?.maxSpecWork, defaults.maxSpecWork),
    maxContracts: pick(overrides?.maxContracts, defaults.maxContracts),
    maxAnchors: pick(overrides?.maxAnchors, defaults.maxAnchors),
    maxEdges: pick(overrides?.maxEdges, defaults.maxEdges),
  };
}
