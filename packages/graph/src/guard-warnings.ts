import type { SnapshotGraph } from "@causoryn/domain";

import type { ArchitecturePolicy, GuardScope } from "./guard-policy-schema.js";
import { SCOPE_NODE_KINDS } from "./guard.js";

/**
 * Evaluation-time notes that are not violations. A rule whose scope holds no node at all cannot
 * find anything, which is different from a rule that looked and found nothing: reporting the two
 * the same way would turn a missing Module layer (an old snapshot, a workspace without sources)
 * into a clean pass.
 *
 * Pure like `findViolations`: no I/O, inputs are not mutated, output order is by rule id.
 */
export interface GuardWarning {
  readonly ruleId: string;
  readonly code: "guard/empty-scope";
  readonly scope: GuardScope;
  readonly message: string;
}

export function findGuardWarnings(
  snapshot: SnapshotGraph,
  policy: ArchitecturePolicy,
): GuardWarning[] {
  const kindsPresent = new Set<string>(snapshot.nodes.map((node) => node.kind));
  const warnings: GuardWarning[] = [];
  for (const rule of policy.rules) {
    if (rule.type !== "no-cycles") continue;
    const scopeKinds = [...SCOPE_NODE_KINDS[rule.scope]];
    if (scopeKinds.some((kind) => kindsPresent.has(kind))) continue;
    warnings.push({
      ruleId: rule.id,
      code: "guard/empty-scope",
      scope: rule.scope,
      message:
        `rule ${rule.id} (no-cycles, scope: ${rule.scope}) was not evaluated: the snapshot has no ` +
        `${scopeKinds.join("/")} node in that scope, so the empty finding set is not a clean pass`,
    });
  }
  return warnings.sort((a, b) => (a.ruleId < b.ruleId ? -1 : a.ruleId > b.ruleId ? 1 : 0));
}
