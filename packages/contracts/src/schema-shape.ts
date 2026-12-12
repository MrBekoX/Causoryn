import { isPlainObject } from "./parse-safety.js";
import { compareStrings, sortUnique } from "./order.js";
import { textUnits, type ProjectionBudget } from "./projection-budget.js";
import { MAX_NESTED_SCHEMA_DEPTH, MAX_NESTED_SCHEMA_NODES } from "./spec-limits.js";
import type { ContractProperty } from "./types.js";

/**
 * Schema shapes (required names + bounded nested property tree) shared by the
 * OpenAPI, AsyncAPI and JSON Schema projections, memoized per document (CAU-04).
 *
 * Inline nested `properties` objects are expanded up to `MAX_NESTED_SCHEMA_DEPTH`
 * and `MAX_NESTED_SCHEMA_NODES` with an active-ancestor cycle guard. A property
 * that is itself a `$ref` preserves its target (`$ref:<pointer>`) and is not
 * followed, so `$ref` cycles terminate after one hop by construction while
 * `$ref` target changes remain visible to compatibility checks. Whenever a cap,
 * cycle, composition keyword (`allOf`/`oneOf`/`anyOf`), or `$ref` sibling prevents
 * full expansion, `nestedPartial: true` is recorded so compatibility emits
 * `discovery-partial` (`unknown`) instead of silent `backward-safe`.
 */

export const COMPOSITION_KEYWORDS = ["allOf", "oneOf", "anyOf"] as const;

const REF_TYPE_PREFIX = "$ref:";

const JSON_SCHEMA_PRIMITIVE_TYPES: ReadonlySet<string> = new Set([
  "string",
  "number",
  "integer",
  "boolean",
  "array",
  "object",
  "null",
]);

export function hasComposition(schema: Record<string, unknown>): boolean {
  return COMPOSITION_KEYWORDS.some((keyword) => Object.hasOwn(schema, keyword));
}

export function formatRefType(ref: string): string {
  return `${REF_TYPE_PREFIX}${ref}`;
}

/** True when `value` is a valid JSON Schema `type` keyword shape (string or non-empty string array). */
export function isJsonSchemaTypeKeyword(value: unknown): boolean {
  if (typeof value === "string") return true;
  return Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === "string");
}

/**
 * Normalizes a JSON Schema / OpenAPI 3.1 `type` keyword (scalar string or array of primitive
 * type names) into a canonical string. Returns `undefined` when `typeRaw` is absent/empty string
 * so callers can fall back to `$ref` / `items` / `properties` / `"unknown"`.
 */
export function normalizeJsonSchemaType(typeRaw: unknown, budget?: ProjectionBudget): string | undefined {
  if (typeof typeRaw === "string") {
    return typeRaw.length > 0 ? typeRaw : undefined;
  }
  if (!Array.isArray(typeRaw)) return undefined;
  budget?.charge(typeRaw.length);
  if (typeRaw.length === 0) return "unknown";
  const members: string[] = [];
  for (const entry of typeRaw) {
    if (typeof entry !== "string") return "unknown";
    const normalized = entry.trim().toLowerCase();
    if (!JSON_SCHEMA_PRIMITIVE_TYPES.has(normalized)) return "unknown";
    members.push(normalized);
  }
  return sortUnique(members, compareStrings).join(" | ");
}

/** Emitted work units of a property tree: 1 per property plus text units of names and types. */
export function propertyTreeEmitUnits(properties: readonly ContractProperty[]): number {
  let units = 0;
  for (const property of properties) {
    units += 1 + textUnits(property.name, property.type);
    if (property.properties !== undefined && property.properties.length > 0) {
      units += propertyTreeEmitUnits(property.properties);
    }
  }
  return units;
}

export interface SchemaShape {
  readonly required: readonly string[];
  readonly properties: readonly ContractProperty[];
  /**
   * Work units of emitting this shape once in a candidate: 1 per property (including
   * nested properties) and per required name, plus the text units of their names and types.
   */
  readonly emitUnits: number;
}

export interface SchemaShapeOptions {
  /** JSON Schema compatibility: infer `"array"` when `items` or `prefixItems` is an object. */
  readonly inferArrayFromItems?: boolean;
}

export const EMPTY_SCHEMA_SHAPE: SchemaShape = { required: [], properties: [], emitUnits: 0 };

interface ExpansionState {
  remainingNestedNodes: number;
  readonly visiting: Set<Record<string, unknown>>;
}

/**
 * Shapes keyed by schema object identity: the target of every `$ref` to the
 * same component, and an inline schema repeated through YAML aliases, are
 * expanded once; later lookups return the same shape (and the same property
 * objects). The first expansion charges 1 unit per `properties` entry and per
 * `required` entry it scans.
 */
export class SchemaShapeCache {
  readonly #shapes = new WeakMap<Record<string, unknown>, SchemaShape>();
  readonly #budget: ProjectionBudget;
  readonly #inferArrayFromItems: boolean;

  constructor(budget: ProjectionBudget, options: SchemaShapeOptions = {}) {
    this.#budget = budget;
    this.#inferArrayFromItems = options.inferArrayFromItems === true;
  }

  shapeOf(schema: Record<string, unknown>): SchemaShape {
    const cached = this.#shapes.get(schema);
    if (cached !== undefined) return cached;

    const state: ExpansionState = {
      remainingNestedNodes: MAX_NESTED_SCHEMA_NODES,
      visiting: new Set<Record<string, unknown>>([schema]),
    };
    const { required, properties } = this.#expandObject(schema, 0, state);

    // Loops, not spreads: `required` can be long enough to overflow call arguments.
    let emitUnits = required.length + propertyTreeEmitUnits(properties);
    for (const name of required) emitUnits += textUnits(name);

    const shape: SchemaShape = { required, properties, emitUnits };
    this.#shapes.set(schema, shape);
    return shape;
  }

  #expandObject(
    schema: Record<string, unknown>,
    depth: number,
    state: ExpansionState,
  ): { readonly required: readonly string[]; readonly properties: readonly ContractProperty[] } {
    const requiredRaw = schema["required"];
    const propertiesRaw = schema["properties"];
    const entries = isPlainObject(propertiesRaw) ? Object.entries(propertiesRaw) : [];
    this.#budget.charge((Array.isArray(requiredRaw) ? requiredRaw.length : 0) + entries.length);

    const required = Array.isArray(requiredRaw)
      ? requiredRaw.filter((entry): entry is string => typeof entry === "string")
      : [];
    const requiredNames = new Set(required);
    // Sort before recursing so nested node-cap consumption is deterministic regardless of key order.
    entries.sort(([a], [b]) => compareStrings(a, b));

    const properties: ContractProperty[] = [];
    for (const [name, propRaw] of entries) {
      if (!isPlainObject(propRaw)) continue;
      const normalizedType = normalizeJsonSchemaType(propRaw["type"], this.#budget);
      const refRaw = propRaw["$ref"];
      const hasRef = typeof refRaw === "string" && refRaw.length > 0;
      const nestedPropsRaw = propRaw["properties"];
      const hasNestedProps = isPlainObject(nestedPropsRaw);
      const type =
        normalizedType !== undefined
          ? normalizedType
          : hasRef
            ? formatRefType(refRaw)
            : this.#inferArrayFromItems && (isPlainObject(propRaw["items"]) || isPlainObject(propRaw["prefixItems"]))
              ? "array"
              : hasNestedProps
                ? "object"
                : "unknown";

      let nestedProperties: readonly ContractProperty[] | undefined;
      let nestedPartial = (hasRef && normalizedType !== undefined) || (hasComposition(propRaw) && type !== "unknown");

      if (hasNestedProps) {
        const childCount = Object.keys(nestedPropsRaw).length;
        if (childCount > 0) {
          if (state.visiting.has(propRaw)) {
            nestedPartial = true;
          } else if (depth >= MAX_NESTED_SCHEMA_DEPTH) {
            this.#budget.charge(1);
            nestedPartial = true;
          } else if (childCount > state.remainingNestedNodes) {
            this.#budget.charge(1);
            state.remainingNestedNodes = 0;
            nestedPartial = true;
          } else {
            state.remainingNestedNodes -= childCount;
            state.visiting.add(propRaw);
            const expanded = this.#expandObject(propRaw, depth + 1, state);
            state.visiting.delete(propRaw);
            if (expanded.properties.length > 0) nestedProperties = expanded.properties;
          }
        }
      }

      properties.push({
        name,
        type,
        required: requiredNames.has(name),
        ...(nestedProperties === undefined ? {} : { properties: nestedProperties }),
        ...(nestedPartial ? { nestedPartial: true } : {}),
      });
    }

    return { required, properties };
  }
}

/**
 * `$ref` string → resolution, computed once per distinct reference string and
 * reused; every lookup charges 1 unit. Keeps repeated (also alias-repeated)
 * references from re-splitting and re-resolving the same pointer.
 */
export class RefCache<T> {
  readonly #resolved = new Map<string, T>();
  readonly #budget: ProjectionBudget;
  readonly #resolve: (ref: string) => T;

  constructor(budget: ProjectionBudget, resolve: (ref: string) => T) {
    this.#budget = budget;
    this.#resolve = resolve;
  }

  get(ref: string): T {
    this.#budget.charge(1);
    if (this.#resolved.has(ref)) return this.#resolved.get(ref) as T;
    const value = this.#resolve(ref);
    this.#resolved.set(ref, value);
    return value;
  }
}

/** Last `/` segment of a reference (the schema id); the whole string if that segment is empty. */
export function lastRefSegment(ref: string): string {
  const segments = ref.split("/");
  const last = segments[segments.length - 1];
  return last === undefined || last.length === 0 ? ref : last;
}
