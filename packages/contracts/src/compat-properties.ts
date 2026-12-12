import {
  clipReason,
  clipText,
  type ContractCompatibilityClassification,
  type ContractCompatibilityFinding,
} from "./compat-types.js";
import { appendAll, compareStrings, sortUnique } from "./order.js";
import { MAX_NESTED_SCHEMA_DEPTH, MAX_NESTED_SCHEMA_NODES } from "./spec-limits.js";
import { classifyTypeChange, compareTypes, jsonTypeMayBeObject, type TypeDirection } from "./type-compat.js";
import type { ContractEvidenceSpan, ContractProperty, ContractSourceKind } from "./types.js";

/**
 * Table-driven property diff shared by every contract side (request/schema,
 * response, GraphQL output/input/member). A *profile* names the rule id,
 * classification and wording of each structural event; the engine owns the
 * certainty gating, the deterministic order and the type-change rule.
 *
 * Certainty discipline (unchanged from the original request-side rules):
 * - requiredness relaxed / property removed need BOTH candidates complete,
 * - requiredness tightened / property added need the BASE candidate complete,
 * - a type change only needs the property to be DECLARED in both candidates,
 *   so it is not gated: a partial candidate still knows the types it declares.
 * Suppressed evaluations are returned so the caller can emit one
 * `discovery-partial` unknown instead of a fabricated claim.
 */

export interface PropertyRuleSpec {
  readonly ruleId: string;
  readonly classification: ContractCompatibilityClassification;
  readonly summary: (name: string) => string;
}

export interface PropertyRuleProfile {
  /** Whose view the types are judged from (see `classifyTypeChange`). */
  readonly direction: TypeDirection;
  /** Rule id of the type-change finding. */
  readonly typeRuleId: string;
  readonly removedRequired?: PropertyRuleSpec;
  readonly removedOptional?: PropertyRuleSpec;
  readonly addedRequired?: PropertyRuleSpec;
  readonly addedOptional?: PropertyRuleSpec;
  /** required -> optional */
  readonly relaxed?: PropertyRuleSpec;
  /** optional -> required */
  readonly tightened?: PropertyRuleSpec;
}

export interface PropertyDiffContext {
  readonly sourceKind: ContractSourceKind;
  readonly baseFull: boolean;
  readonly bothFull: boolean;
  readonly evidence: readonly ContractEvidenceSpan[];
  /** Maps a property name to the label used in findings (for example `User.posts(first)`). */
  readonly qualify?: (name: string) => string;
  /** Appended to every summary (for example `response 200`) when one candidate holds several scopes. */
  readonly scope?: string;
}

export interface PropertyDiffResult {
  readonly findings: ContractCompatibilityFinding[];
  /** `<property> (<ruleId>)` notes of evaluations skipped because of partial discovery. */
  readonly suppressed: string[];
}

export const REQUEST_PROFILE: PropertyRuleProfile = {
  direction: "request",
  typeRuleId: "property-type-changed",
  removedRequired: {
    ruleId: "required-property-removed",
    classification: "breaking_candidate",
    summary: (name) =>
      `required property "${name}" is missing in the target version ` +
      "(removing a required property → breaking_candidate)",
  },
  removedOptional: {
    ruleId: "optional-property-removed",
    classification: "risk",
    summary: (name) =>
      `optional property "${name}" is missing in the target version — the inverse of the ` +
      "optional-addition rule; flagged as risk (not counted as a breaking change)",
  },
  addedRequired: {
    ruleId: "added-required-property",
    classification: "risk",
    summary: (name) =>
      `NEW required property "${name}" in target — existing producers do not send it; ` +
      "flagged as risk (not counted as a breaking change)",
  },
  addedOptional: {
    ruleId: "optional-property-added",
    classification: "backward-safe",
    summary: (name) => `new optional property "${name}" (rule: a new optional field → backward-safe)`,
  },
  relaxed: {
    ruleId: "required-property-relaxed",
    classification: "backward-safe",
    summary: (name) =>
      `property "${name}" exists in both versions; only its requiredness was relaxed ` +
      "(required→optional) — existing senders remain valid",
  },
  tightened: {
    ruleId: "optional-property-made-required",
    classification: "risk",
    summary: (name) =>
      `property "${name}" was optional in base and is required in target ` +
      "(nullable→required → risk; discovery tracks the required list, not nullability)",
  },
};

/** Response side: consumers READ these properties, so the request-side directions flip. */
export const RESPONSE_PROFILE: PropertyRuleProfile = {
  direction: "response",
  typeRuleId: "response-property-type-changed",
  removedRequired: {
    ruleId: "response-property-removed",
    classification: "breaking_candidate",
    summary: (name) =>
      `response property "${name}" is missing in the target response — consumers may read it ` +
      "(removing a response property → breaking_candidate)",
  },
  removedOptional: {
    ruleId: "response-property-removed",
    classification: "breaking_candidate",
    summary: (name) =>
      `response property "${name}" is missing in the target response — consumers may read it ` +
      "(removing a response property → breaking_candidate)",
  },
  addedRequired: {
    ruleId: "response-property-added",
    classification: "backward-safe",
    summary: (name) =>
      `new response property "${name}" — existing consumers ignore fields they do not read (backward-safe)`,
  },
  addedOptional: {
    ruleId: "response-property-added",
    classification: "backward-safe",
    summary: (name) =>
      `new response property "${name}" — existing consumers ignore fields they do not read (backward-safe)`,
  },
  relaxed: {
    ruleId: "response-property-made-optional",
    classification: "breaking_candidate",
    summary: (name) =>
      `response property "${name}" was always present in base and is optional in target — consumers ` +
      "may rely on it (required→optional on a response → breaking_candidate)",
  },
  tightened: {
    ruleId: "response-property-made-required",
    classification: "backward-safe",
    summary: (name) =>
      `response property "${name}" is now always present (optional→required on a response — ` +
      "the producer guarantees more)",
  },
};

function scoped(summary: string, scope: string | undefined): string {
  return scope === undefined ? summary : `${summary} [${scope}]`;
}

function pushRule(
  into: ContractCompatibilityFinding[],
  spec: PropertyRuleSpec,
  label: string,
  ctx: PropertyDiffContext,
): void {
  into.push({
    ruleId: spec.ruleId,
    classification: spec.classification,
    summary: scoped(spec.summary(label), ctx.scope),
    property: label,
    evidence: ctx.evidence,
  });
}

function isJsonSchemaKind(sourceKind: ContractSourceKind): boolean {
  return sourceKind === "openapi" || sourceKind === "asyncapi" || sourceKind === "json-schema";
}

function canHaveObjectProperties(property: ContractProperty): boolean {
  return (
    property.properties !== undefined ||
    property.nestedPartial === true ||
    jsonTypeMayBeObject(property.type)
  );
}

interface NestedDiffState {
  remainingNestedNodes: number;
  readonly visitingBase: Set<readonly ContractProperty[]>;
  readonly visitingTarget: Set<readonly ContractProperty[]>;
}

function typeFinding(
  before: ContractProperty,
  after: ContractProperty,
  label: string,
  profile: PropertyRuleProfile,
  ctx: PropertyDiffContext,
): ContractCompatibilityFinding | undefined {
  const comparison = compareTypes(ctx.sourceKind, before.type, after.type);
  if (comparison.relation === "equal") return undefined;
  const classification = classifyTypeChange(comparison.relation, profile.direction);
  const side = profile.direction === "request" ? "request side" : "response side";
  return {
    ruleId: profile.typeRuleId,
    classification,
    summary: scoped(
      `property "${label}" type changed from "${clipText(before.type)}" to "${clipText(after.type)}" — ` +
        `${clipReason(comparison.reason)} (${side}: ${comparison.relation} → ${classification})`,
      ctx.scope,
    ),
    property: label,
    evidence: ctx.evidence,
  };
}

function diffPropertiesBounded(
  base: readonly ContractProperty[],
  target: readonly ContractProperty[],
  profile: PropertyRuleProfile,
  ctx: PropertyDiffContext,
  depth: number,
  state: NestedDiffState,
): PropertyDiffResult {
  const findings: ContractCompatibilityFinding[] = [];
  const suppressed: string[] = [];
  const qualify = ctx.qualify ?? ((name: string): string => name);

  const baseProps = new Map<string, ContractProperty>();
  for (const property of base) baseProps.set(property.name, property);
  const targetProps = new Map<string, ContractProperty>();
  for (const property of target) targetProps.set(property.name, property);

  for (const name of sortUnique([...baseProps.keys(), ...targetProps.keys()], compareStrings)) {
    const before = baseProps.get(name);
    const after = targetProps.get(name);
    const label = qualify(name);

    const gated = (
      spec: PropertyRuleSpec | undefined,
      allowed: boolean,
    ): void => {
      if (spec === undefined) return;
      if (allowed) pushRule(findings, spec, label, ctx);
      else suppressed.push(`${label} (${spec.ruleId})`);
    };

    if (before !== undefined && after !== undefined) {
      if (before.required && !after.required) gated(profile.relaxed, ctx.bothFull);
      if (!before.required && after.required) gated(profile.tightened, ctx.baseFull);
      if (before.type === after.type) {
        if (isJsonSchemaKind(ctx.sourceKind)) {
          const comparison = compareTypes(ctx.sourceKind, before.type, after.type);
          if (comparison.relation === "undecidable") {
            suppressed.push(`${label} (${profile.typeRuleId})`);
          }
        }
      } else {
        const changed = typeFinding(before, after, label, profile, ctx);
        if (changed !== undefined) findings.push(changed);
      }

      const hasNested =
        before.properties !== undefined ||
        after.properties !== undefined ||
        before.nestedPartial === true ||
        after.nestedPartial === true;
      if (hasNested && canHaveObjectProperties(before) && canHaveObjectProperties(after)) {
        const nestedBaseFull = ctx.baseFull && before.nestedPartial !== true;
        const nestedBothFull = ctx.bothFull && before.nestedPartial !== true && after.nestedPartial !== true;
        const alreadyPartial = before.nestedPartial === true || after.nestedPartial === true;
        if (alreadyPartial) {
          suppressed.push(`${label} (nested-object-comparison)`);
        }
        const baseChildren = before.properties ?? [];
        const targetChildren = after.properties ?? [];
        if (baseChildren.length > 0 || targetChildren.length > 0) {
          const childCost = Math.max(baseChildren.length, targetChildren.length);
          const capOrCycle =
            depth >= MAX_NESTED_SCHEMA_DEPTH ||
            state.visitingBase.has(baseChildren) ||
            state.visitingTarget.has(targetChildren) ||
            childCost > state.remainingNestedNodes;
          if (capOrCycle) {
            if (!alreadyPartial) suppressed.push(`${label} (nested-object-comparison)`);
            if (childCost > state.remainingNestedNodes) state.remainingNestedNodes = 0;
          } else {
            state.remainingNestedNodes -= childCost;
            state.visitingBase.add(baseChildren);
            state.visitingTarget.add(targetChildren);
            const nested = diffPropertiesBounded(
              baseChildren,
              targetChildren,
              profile,
              {
                ...ctx,
                baseFull: nestedBaseFull,
                bothFull: nestedBothFull,
                qualify: (childName) => `${label}.${childName}`,
              },
              depth + 1,
              state,
            );
            state.visitingBase.delete(baseChildren);
            state.visitingTarget.delete(targetChildren);
            appendAll(findings, nested.findings);
            appendAll(suppressed, nested.suppressed);
          }
        }
      }
      continue;
    }
    if (before !== undefined) {
      gated(before.required ? profile.removedRequired : profile.removedOptional, ctx.bothFull);
      continue;
    }
    if (after !== undefined) {
      gated(after.required ? profile.addedRequired : profile.addedOptional, ctx.baseFull);
    }
  }
  return { findings, suppressed };
}

/** Diffs two property lists (including bounded nested objects) under one profile; pure and order-independent. */
export function diffProperties(
  base: readonly ContractProperty[],
  target: readonly ContractProperty[],
  profile: PropertyRuleProfile,
  ctx: PropertyDiffContext,
): PropertyDiffResult {
  const state: NestedDiffState = {
    remainingNestedNodes: MAX_NESTED_SCHEMA_NODES,
    visitingBase: new Set<readonly ContractProperty[]>([base]),
    visitingTarget: new Set<readonly ContractProperty[]>([target]),
  };
  return diffPropertiesBounded(base, target, profile, ctx, 0, state);
}
