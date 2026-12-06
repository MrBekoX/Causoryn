import type { ContractCompatibilityClassification } from "./compat-types.js";
import {
  EQUAL_TYPES,
  incompatible,
  narrowing,
  undecidable,
  widening,
  type TypeComparison,
  type TypeRelation,
} from "./type-relation.js";
import { compareGraphqlTypes } from "./type-compat-graphql.js";
import { compareProtobufTypes } from "./type-compat-protobuf.js";
import { compareSqlTypes } from "./type-compat-sql.js";
import type { ContractSourceKind } from "./types.js";

export type { TypeComparison, TypeRelation };

/**
 * Deterministic property-type comparison (A1: type changes were invisible).
 *
 * Every format reports a `TypeRelation` (see `type-relation.ts`) of the TARGET
 * type against the BASE type; `classifyTypeChange` maps it to a classification
 * for one DIRECTION: `request` is data the contract accepts (old data must
 * stay valid: widening is safe); `response` is data the contract emits to
 * existing consumers (target values must stay inside the old value set:
 * narrowing is safe). Pure: no I/O, no clock, no randomness.
 */

export type TypeDirection = "request" | "response";

export function classifyTypeChange(
  relation: TypeRelation,
  direction: TypeDirection,
): ContractCompatibilityClassification {
  switch (relation) {
    case "equal":
      return "backward-safe";
    case "widening":
      return direction === "request" ? "backward-safe" : "breaking_candidate";
    case "narrowing":
      return direction === "request" ? "breaking_candidate" : "backward-safe";
    case "incompatible":
      return "breaking_candidate";
    case "undecidable":
      return "unknown";
  }
}

const JSON_TYPES: ReadonlySet<string> = new Set([
  "string",
  "number",
  "integer",
  "boolean",
  "array",
  "object",
  "null",
]);

/** OpenAPI / AsyncAPI / JSON Schema `type` keyword (`ref` / `unknown` = not resolved by discovery). */
function compareJsonTypes(before: string, after: string): TypeComparison {
  const a = before.trim().toLowerCase();
  const b = after.trim().toLowerCase();
  if (a === b) return EQUAL_TYPES;
  if (!JSON_TYPES.has(a) || !JSON_TYPES.has(b)) {
    return undecidable("a type could not be resolved by discovery (ref/unknown), so the change cannot be judged");
  }
  if (a === "integer" && b === "number") {
    return widening("integer widened to number (every integer is a valid number)");
  }
  if (a === "number" && b === "integer") {
    return narrowing("number narrowed to integer (fractions are no longer valid)");
  }
  return incompatible(`${a} is not compatible with ${b}`);
}

/** Compares two type spellings of ONE format; same spelling after normalisation is `equal`. */
export function compareTypes(
  sourceKind: ContractSourceKind,
  before: string,
  after: string,
): TypeComparison {
  switch (sourceKind) {
    case "sql":
      return compareSqlTypes(before, after);
    case "protobuf":
      return compareProtobufTypes(before, after);
    case "graphql":
      return compareGraphqlTypes(before, after);
    case "openapi":
    case "asyncapi":
    case "json-schema":
      return compareJsonTypes(before, after);
  }
}
