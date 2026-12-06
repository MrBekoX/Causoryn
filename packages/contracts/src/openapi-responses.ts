import { isPlainObject } from "./parse-safety.js";
import { compareStrings } from "./order.js";
import { textUnits, type ProjectionBudget } from "./projection-budget.js";
import type { RefCache, SchemaShapeCache } from "./schema-shape.js";
import type { ContractResponseShape } from "./types.js";

/**
 * Response-side projection of an OpenAPI operation (gate 7a).
 *
 * Every response that declares a content schema becomes one
 * {@link ContractResponseShape}. The body is read from `application/json` when
 * it has a schema, otherwise from the alphabetically first media type that does
 * (deterministic); the chosen media type travels with the shape so two sides
 * that read different media types are never compared property by property. A
 * local `#/components/schemas` `$ref` is expanded once per document through the
 * shared caches, and an `array` body is unwrapped by exactly one level
 * (`items`). A response object that is itself a local
 * `#/components/responses/<Name>` `$ref` is followed exactly one level.
 *
 * Anything that cannot be read inside the file is carried with
 * `resolved: false` and NO properties, so the compatibility layer reports
 * `discovery-partial` instead of "every property was removed" or "nothing
 * changed": an external or dangling schema `$ref`, an `allOf/oneOf/anyOf` body
 * (its members are not merged), and a response `$ref` that is external,
 * missing or itself a `$ref` (that one also sets `presenceUnknown`, because it
 * is not even known whether the response declares a body).
 *
 * Limits (documented): nested objects are not followed (one-level property
 * list, as for requests); a response `$ref` chain is not followed past one
 * level.
 */

/** A `$ref` string resolved once per document: its schema id and its local target, if any. */
export interface ResolvedSchemaRef {
  readonly id: string;
  readonly target: Record<string, unknown> | undefined;
}

/** The content entry a body is read from: its media type and schema object. */
export interface SelectedContent {
  readonly mediaType: string;
  readonly schema: Record<string, unknown>;
}

const JSON_MEDIA_TYPE = "application/json";
const COMPOSITION_KEYWORDS = ["allOf", "oneOf", "anyOf"] as const;
const COMPONENT_RESPONSE_PREFIX = "#/components/responses/";

function schemaOf(entry: unknown): Record<string, unknown> | undefined {
  return isPlainObject(entry) && isPlainObject(entry["schema"])
    ? (entry["schema"] as Record<string, unknown>)
    : undefined;
}

/**
 * Picks the content entry of a request/response body: `preferred` (when given
 * and it has a schema), else the alphabetically first media type with a schema.
 */
export function selectContent(
  container: Record<string, unknown> | undefined,
  preferred?: string,
): SelectedContent | undefined {
  if (container === undefined) return undefined;
  const content = container["content"];
  if (!isPlainObject(content)) return undefined;
  if (preferred !== undefined && Object.hasOwn(content, preferred)) {
    const schema = schemaOf(content[preferred]);
    if (schema !== undefined) return { mediaType: preferred, schema };
  }
  for (const key of Object.keys(content).sort(compareStrings)) {
    const schema = schemaOf(content[key]);
    if (schema !== undefined) return { mediaType: key, schema };
  }
  return undefined;
}

/**
 * The one media type rule for every body (request and response): `application/json`
 * when it has a schema, else the alphabetically first media type that does.
 */
export function bodyContent(container: Record<string, unknown> | undefined): SelectedContent | undefined {
  return selectContent(container, JSON_MEDIA_TYPE);
}

/** Numeric status codes first (ascending), then `2XX`-style ranges and `default` lexically. */
export function compareStatusCodes(a: string, b: string): number {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  return compareStrings(a, b);
}

function bodyTypeOf(schema: Record<string, unknown>): string | undefined {
  const type = schema["type"];
  if (typeof type === "string" && type.length > 0) return type;
  return isPlainObject(schema["properties"]) ? "object" : undefined;
}

function hasComposition(schema: Record<string, unknown>): boolean {
  return COMPOSITION_KEYWORDS.some((keyword) => Object.hasOwn(schema, keyword));
}

/**
 * One-level, own-key resolution of `#/components/responses/<Name>`. Undefined
 * means "cannot be read here": not a local components ref, a name that is a
 * deeper or escaped pointer, a key that is not an own property (prototype keys),
 * a non-object, or a component response that is itself a `$ref` (not followed).
 */
function resolveComponentResponse(
  ref: string,
  componentResponses: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (componentResponses === undefined || !ref.startsWith(COMPONENT_RESPONSE_PREFIX)) return undefined;
  const key = ref.slice(COMPONENT_RESPONSE_PREFIX.length);
  if (key.length === 0 || key.includes("/") || key.includes("~") || key.includes("%")) return undefined;
  if (!Object.hasOwn(componentResponses, key)) return undefined;
  const found = componentResponses[key];
  if (!isPlainObject(found) || typeof found["$ref"] === "string") return undefined;
  return found;
}

/**
 * The response object to read: the object itself, or its local components
 * target when it is a `$ref`. Undefined means the `$ref` cannot be followed.
 */
export function readableResponse(
  raw: Record<string, unknown>,
  componentResponses: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const ref = raw["$ref"];
  return typeof ref === "string" ? resolveComponentResponse(ref, componentResponses) : raw;
}

export function responseShapes(
  op: Record<string, unknown>,
  refs: RefCache<ResolvedSchemaRef>,
  shapes: SchemaShapeCache,
  budget: ProjectionBudget,
  componentResponses?: Record<string, unknown>,
): ContractResponseShape[] {
  const responses = op["responses"];
  if (!isPlainObject(responses)) return [];
  const result: ContractResponseShape[] = [];
  for (const status of Object.keys(responses).sort(compareStatusCodes)) {
    budget.charge(1);
    const raw = responses[status];
    if (!isPlainObject(raw)) continue;

    const response = readableResponse(raw, componentResponses);
    if (response === undefined) {
      budget.charge(2 + textUnits(status));
      result.push({ status, resolved: false, presenceUnknown: true, properties: [] });
      continue;
    }

    const content = bodyContent(response);
    if (content === undefined) continue;
    const schema = content.schema;

    let bodyType = bodyTypeOf(schema);
    let element: Record<string, unknown> = schema;
    if (bodyType === "array" && isPlainObject(schema["items"])) {
      element = schema["items"] as Record<string, unknown>;
    }
    const isArray = element !== schema;

    const ref = element["$ref"];
    let schemaId: string | undefined;
    let unreadableRef = false;
    let source: Record<string, unknown> = element;
    if (typeof ref === "string") {
      const found = refs.get(ref);
      schemaId = found.id;
      if (found.target === undefined) unreadableRef = true;
      else source = found.target;
    }
    // allOf/oneOf/anyOf members are not merged into a property list: an empty list
    // would read as "no properties", so the body is unreadable instead.
    const composed = !unreadableRef && [schema, element, source].some(hasComposition);
    const resolved = !unreadableRef && !composed;

    const shape = resolved ? shapes.shapeOf(source) : undefined;
    if (isArray) bodyType = "array";
    else if (typeof ref === "string") bodyType = unreadableRef ? "unknown" : bodyTypeOf(source);

    const entry: ContractResponseShape = {
      status,
      mediaType: content.mediaType,
      ...(schemaId === undefined ? {} : { schemaId }),
      ...(bodyType === undefined ? {} : { bodyType }),
      resolved,
      properties: shape === undefined ? [] : [...shape.properties],
    };
    // Emitted representation (charged per candidate even when the shape is shared):
    // the response entry, one unit per property and the text of names and types.
    let emitUnits = 1 + entry.properties.length + textUnits(status, content.mediaType, schemaId, bodyType);
    for (const property of entry.properties) emitUnits += textUnits(property.name, property.type);
    budget.charge(emitUnits);
    result.push(entry);
  }
  return result;
}
