import {
  diffProperties,
  type PropertyDiffContext,
  type PropertyDiffResult,
  type PropertyRuleProfile,
  type PropertyRuleSpec,
} from "./compat-properties.js";
import { diffResponses } from "./compat-responses.js";
import type { ContractCompatibilityClassification, ContractCompatibilityFinding } from "./compat-types.js";
import { appendAll, compareStrings } from "./order.js";
import type { ContractCandidate, ContractEvidenceSpan, ContractProperty } from "./types.js";

/**
 * GraphQL compatibility rules (breaking-change rules in the spirit of the
 * GraphQL specification's schema evolution guidance and graphql-js
 * `findBreakingChanges`, restated here as deterministic rules).
 *
 * Direction matters because types are compared as value sets:
 * - OUTPUT positions (object / interface fields, operation results): clients
 *   READ them. Removing a field, widening its type (`T!` -> `T`) or changing
 *   its named type breaks queries; narrowing (`T` -> `T!`) is safe.
 * - INPUT positions (arguments, input object fields): clients SEND them. A
 *   removed argument/field, a new required one, a made-required one or a
 *   narrowed type (`T` -> `T!`) breaks queries; widening is safe.
 * - Enum values and union members: removal breaks, addition is a `risk`
 *   (clients that handle every member exhaustively can break).
 * Nullability lives in the type text, so output fields carry no separate
 * requiredness rule (it would repeat the type rule); arguments and input
 * fields keep one because a default value changes requiredness without
 * changing the type.
 */

function rule(
  ruleId: string,
  classification: ContractCompatibilityClassification,
  summary: (label: string) => string,
): PropertyRuleSpec {
  return { ruleId, classification, summary };
}

const OUTPUT_FIELD_PROFILE: PropertyRuleProfile = (() => {
  const removed = rule(
    "graphql-field-removed",
    "breaking_candidate",
    (label) => `field "${label}" is missing in the target — queries that select it become invalid (removing a field → breaking_candidate)`,
  );
  const added = rule(
    "graphql-field-added",
    "backward-safe",
    (label) => `new field "${label}" — existing queries do not select it (backward-safe)`,
  );
  return {
    direction: "response",
    typeRuleId: "graphql-field-type-changed",
    removedRequired: removed,
    removedOptional: removed,
    addedRequired: added,
    addedOptional: added,
  };
})();

/** Arguments and input object fields share the input-side rules; only the noun and rule stem differ. */
function inputProfile(stem: string, noun: string): PropertyRuleProfile {
  return {
    direction: "request",
    typeRuleId: `${stem}-type-changed`,
    removedRequired: rule(
      `${stem}-removed`,
      "breaking_candidate",
      (label) => `${noun} "${label}" is missing in the target — queries that pass it become invalid (removing an ${noun} → breaking_candidate)`,
    ),
    removedOptional: rule(
      `${stem}-removed`,
      "breaking_candidate",
      (label) => `${noun} "${label}" is missing in the target — queries that pass it become invalid (removing an ${noun} → breaking_candidate)`,
    ),
    addedRequired: rule(
      `${stem}-added-required`,
      "breaking_candidate",
      (label) => `new required ${noun} "${label}" (non-null without a default) — existing queries do not pass it and become invalid (breaking_candidate)`,
    ),
    addedOptional: rule(
      `${stem}-added-optional`,
      "backward-safe",
      (label) => `new optional ${noun} "${label}" (nullable or with a default) — existing queries stay valid (backward-safe)`,
    ),
    relaxed: rule(
      `${stem}-made-optional`,
      "backward-safe",
      (label) => `${noun} "${label}" is no longer required (nullable or now has a default) — existing queries stay valid (backward-safe)`,
    ),
    tightened: rule(
      `${stem}-made-required`,
      "breaking_candidate",
      (label) => `${noun} "${label}" is now required (non-null without a default) — queries that omit it become invalid (breaking_candidate)`,
    ),
  };
}

const ARGUMENT_PROFILE = inputProfile("graphql-argument", "argument");
const INPUT_FIELD_PROFILE = inputProfile("graphql-input-field", "input field");

function memberProfile(stem: string, noun: string, addedClassification: ContractCompatibilityClassification): PropertyRuleProfile {
  const removed = rule(
    `${stem}-removed`,
    "breaking_candidate",
    (label) => `${noun} "${label}" is missing in the target (removing the ${noun} → breaking_candidate)`,
  );
  const added = rule(
    `${stem}-added`,
    addedClassification,
    (label) =>
      `new ${noun} "${label}" in the target — clients that handle every ${noun} exhaustively can break (flagged as risk, not counted as a breaking change)`,
  );
  return {
    direction: "request",
    typeRuleId: `${stem}-type-changed`,
    removedRequired: removed,
    removedOptional: removed,
    addedRequired: added,
    addedOptional: added,
  };
}

const ENUM_PROFILE = memberProfile("graphql-enum-value", "enum value", "risk");
const UNION_PROFILE = memberProfile("graphql-union-member", "union member", "risk");
const INTERFACE_PROFILE = memberProfile("graphql-interface", "implemented interface", "risk");

const IMPLEMENTS_PREFIX = "&";

function isImplements(property: ContractProperty): boolean {
  return property.name.startsWith(IMPLEMENTS_PREFIX);
}

function merge(into: { findings: ContractCompatibilityFinding[]; suppressed: string[] }, part: PropertyDiffResult): void {
  appendAll(into.findings, part.findings);
  appendAll(into.suppressed, part.suppressed);
}

function byName(properties: readonly ContractProperty[]): Map<string, ContractProperty> {
  const map = new Map<string, ContractProperty>();
  for (const property of properties) if (!map.has(property.name)) map.set(property.name, property);
  return map;
}

/** Object / interface candidates: fields (output), field arguments (input) and implemented interfaces. */
function diffObjectLike(base: ContractCandidate, target: ContractCandidate, ctx: PropertyDiffContext): PropertyDiffResult {
  const result: PropertyDiffResult = { findings: [], suppressed: [] };
  const type = base.qualifiedName;
  const baseFields = base.properties.filter((property) => !isImplements(property));
  const targetFields = target.properties.filter((property) => !isImplements(property));

  merge(result, diffProperties(baseFields, targetFields, OUTPUT_FIELD_PROFILE, { ...ctx, qualify: (name) => `${type}.${name}` }));
  merge(
    result,
    diffProperties(
      base.properties.filter(isImplements),
      target.properties.filter(isImplements),
      INTERFACE_PROFILE,
      { ...ctx, qualify: (name) => `${type}.${name.slice(IMPLEMENTS_PREFIX.length)}` },
    ),
  );

  // Argument lists of fields that exist on both sides (a removed field is reported once, as a field).
  const targetByName = byName(targetFields);
  for (const field of [...baseFields].sort((a, b) => compareStrings(a.name, b.name))) {
    const counterpart = targetByName.get(field.name);
    if (counterpart === undefined) continue;
    merge(
      result,
      diffProperties(field.arguments ?? [], counterpart.arguments ?? [], ARGUMENT_PROFILE, {
        ...ctx,
        qualify: (name) => `${type}.${field.name}(${name})`,
      }),
    );
  }
  return result;
}

/**
 * Pair diff for two GraphQL candidates. A definition that changes kind is one
 * breaking finding and its members are not compared (they are incomparable).
 */
export function diffGraphqlContract(
  base: ContractCandidate,
  target: ContractCandidate,
  baseFull: boolean,
  bothFull: boolean,
  evidence: readonly ContractEvidenceSpan[],
): PropertyDiffResult {
  const ctx: PropertyDiffContext = { sourceKind: "graphql", baseFull, bothFull, evidence };
  const result: PropertyDiffResult = { findings: [], suppressed: [] };

  if (base.graphqlKind !== target.graphqlKind) {
    result.findings.push({
      ruleId: "graphql-kind-changed",
      classification: "breaking_candidate",
      summary:
        `"${base.qualifiedName}" changed from ${base.graphqlKind ?? "an unknown kind"} to ` +
        `${target.graphqlKind ?? "an unknown kind"} — the definitions are not comparable member by member (breaking_candidate)`,
      evidence,
    });
    return result;
  }

  switch (base.graphqlKind) {
    case "operation":
      merge(
        result,
        diffProperties(base.properties, target.properties, ARGUMENT_PROFILE, {
          ...ctx,
          qualify: (name) => `${base.qualifiedName}(${name})`,
        }),
      );
      merge(result, diffResponses(base, target, evidence));
      break;
    case "object":
    case "interface":
      merge(result, diffObjectLike(base, target, ctx));
      break;
    case "input":
      merge(result, diffProperties(base.properties, target.properties, INPUT_FIELD_PROFILE, { ...ctx, qualify: (name) => `${base.qualifiedName}.${name}` }));
      break;
    case "enum":
      merge(result, diffProperties(base.properties, target.properties, ENUM_PROFILE, { ...ctx, qualify: (name) => `${base.qualifiedName}.${name}` }));
      break;
    case "union":
      merge(result, diffProperties(base.properties, target.properties, UNION_PROFILE, { ...ctx, qualify: (name) => `${base.qualifiedName}.${name}` }));
      break;
    default:
      break; // scalar (or an unknown kind): nothing to compare member by member
  }
  return result;
}
