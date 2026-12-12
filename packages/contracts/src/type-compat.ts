import { clipText, type ContractCompatibilityClassification } from "./compat-types.js";
import { compareStrings, sortUnique } from "./order.js";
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

/** Canonical prefix used on `ContractProperty.type` when preserving an unexpanded `$ref` target. */
export const REF_TYPE_PREFIX = "$ref:";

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

/**
 * Disjoint value-set atoms for JSON Schema 2020-12 / OpenAPI 3.1 types.
 * `number` covers both `"integer"` and `"fractional"`, so `integer ⊂ number`
 * falls out of plain subset inclusion for single types and unions alike.
 */
type JsonAtom = "string" | "integer" | "fractional" | "boolean" | "array" | "object" | "null";

interface ParsedJsonType {
  readonly atoms: ReadonlySet<JsonAtom>;
  readonly label: string;
}

function parseJsonType(raw: string): ParsedJsonType | undefined {
  const atoms = new Set<JsonAtom>();
  const members: string[] = [];
  let start = 0;
  // Linear scan without splitting into a large intermediate array on hostile inputs.
  while (start <= raw.length) {
    const sep = raw.indexOf("|", start);
    const end = sep === -1 ? raw.length : sep;
    const token = raw.slice(start, end).trim().toLowerCase();
    if (token.length === 0 || !JSON_TYPES.has(token)) return undefined;
    members.push(token);
    if (token === "number") {
      atoms.add("integer");
      atoms.add("fractional");
    } else {
      atoms.add(token as JsonAtom);
    }
    if (sep === -1) break;
    start = sep + 1;
  }
  if (atoms.size === 0) return undefined;
  return {
    atoms,
    label: sortUnique(members, compareStrings).join(" | "),
  };
}

function isSubset(small: ReadonlySet<JsonAtom>, large: ReadonlySet<JsonAtom>): boolean {
  if (small.size > large.size) return false;
  for (const atom of small) {
    if (!large.has(atom)) return false;
  }
  return true;
}

function extractRefTarget(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length > REF_TYPE_PREFIX.length && trimmed.slice(0, REF_TYPE_PREFIX.length).toLowerCase() === REF_TYPE_PREFIX) {
    return trimmed.slice(REF_TYPE_PREFIX.length);
  }
  return undefined;
}

function describeUnresolvedJsonTypes(before: string, after: string): string {
  const refA = extractRefTarget(before);
  const refB = extractRefTarget(after);
  if (refA !== undefined && refB !== undefined) {
    if (refA !== refB) {
      return `referenced schema changed ("${clipText(refA)}" → "${clipText(refB)}") and was not resolved by discovery, so the change cannot be judged`;
    }
    return `referenced schema "${clipText(refA)}" was not resolved by discovery, so equivalence cannot be proven`;
  }
  return "a type could not be resolved by discovery (ref/unknown), so the change cannot be judged";
}

/** True when a JSON-schema type spelling can represent an object (e.g. `"object"` or `"null | object"`). */
export function jsonTypeMayBeObject(raw: string): boolean {
  const parsed = parseJsonType(raw);
  return parsed !== undefined && parsed.atoms.has("object");
}

/**
 * OpenAPI / AsyncAPI / JSON Schema `type` keyword (single type or OAS 3.1 / JSON Schema 2020-12
 * `|`-joined type union). Never short-circuits `"unknown"`, `"ref"`, or `"$ref:..."` as equal.
 */
function compareJsonTypes(before: string, after: string): TypeComparison {
  // O(1) fast path only for exact valid primitive JSON types (never unknown/ref).
  if (before === after && JSON_TYPES.has(before)) return EQUAL_TYPES;

  const parsedA = parseJsonType(before);
  const parsedB = parseJsonType(after);
  if (parsedA === undefined || parsedB === undefined) {
    return undecidable(describeUnresolvedJsonTypes(before, after));
  }

  const aSubsetB = isSubset(parsedA.atoms, parsedB.atoms);
  const bSubsetA = isSubset(parsedB.atoms, parsedA.atoms);
  if (aSubsetB && bSubsetA) return EQUAL_TYPES;
  if (aSubsetB) {
    if (parsedA.label === "integer" && parsedB.label === "number") {
      return widening("integer widened to number (every integer is a valid number)");
    }
    return widening(`${parsedA.label} widened to ${parsedB.label} (every base value remains valid)`);
  }
  if (bSubsetA) {
    if (parsedA.label === "number" && parsedB.label === "integer") {
      return narrowing("number narrowed to integer (fractions are no longer valid)");
    }
    return narrowing(`${parsedA.label} narrowed to ${parsedB.label} (some base values are no longer valid)`);
  }
  return incompatible(`${parsedA.label} is not compatible with ${parsedB.label}`);
}

/** Compares two type spellings of ONE format; unresolved JSON types/refs are always `undecidable`. */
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
