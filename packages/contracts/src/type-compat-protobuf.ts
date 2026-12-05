import {
  EQUAL_TYPES,
  incompatible,
  narrowing,
  undecidable,
  widening,
  type TypeComparison,
} from "./type-relation.js";

/**
 * Protobuf field type comparison. Reference: protobuf.dev "Updating A Message
 * Type" (wire-compatible changes). Only the changes that guide documents as
 * wire-compatible AND value-preserving are `widening`; a different wire group
 * is `incompatible`; everything that depends on information discovery does not
 * have (enum vs message, UTF-8 validity, signedness reinterpretation, map and
 * cardinality changes) is `undecidable`.
 */

type WireGroup = "varint" | "zigzag" | "fixed32" | "fixed64" | "float" | "double" | "len";

interface ScalarInfo {
  readonly group: WireGroup;
  readonly bits: number;
  readonly unsigned: boolean;
}

const SCALARS: ReadonlyMap<string, ScalarInfo> = new Map([
  ["bool", { group: "varint", bits: 1, unsigned: true }],
  ["int32", { group: "varint", bits: 32, unsigned: false }],
  ["int64", { group: "varint", bits: 64, unsigned: false }],
  ["uint32", { group: "varint", bits: 32, unsigned: true }],
  ["uint64", { group: "varint", bits: 64, unsigned: true }],
  ["sint32", { group: "zigzag", bits: 32, unsigned: false }],
  ["sint64", { group: "zigzag", bits: 64, unsigned: false }],
  ["fixed32", { group: "fixed32", bits: 32, unsigned: true }],
  ["sfixed32", { group: "fixed32", bits: 32, unsigned: false }],
  ["fixed64", { group: "fixed64", bits: 64, unsigned: true }],
  ["sfixed64", { group: "fixed64", bits: 64, unsigned: false }],
  ["float", { group: "float", bits: 32, unsigned: false }],
  ["double", { group: "double", bits: 64, unsigned: false }],
  ["string", { group: "len", bits: 0, unsigned: false }],
  ["bytes", { group: "len", bits: 0, unsigned: false }],
]);

/** Scalar groups that can never be an enum (varint) nor a message (length-delimited). */
const NEVER_NAMED: ReadonlySet<WireGroup> = new Set(["zigzag", "fixed32", "fixed64", "float", "double"]);

interface ParsedField {
  readonly repeated: boolean;
  readonly isMap: boolean;
  /** Element type (scalar name, named type without leading dot) or the whole canonical map text. */
  readonly element: string;
}

function parseField(raw: string): ParsedField {
  const words = raw.trim().split(/\s+/u).filter((word) => word.length > 0);
  const repeated = words[0] === "repeated";
  const typeText = (repeated ? words.slice(1) : words).join("");
  if (typeText.startsWith("map<")) return { repeated, isMap: true, element: typeText };
  return { repeated, isMap: false, element: typeText.startsWith(".") ? typeText.slice(1) : typeText };
}

function compareScalars(a: ScalarInfo, b: ScalarInfo, an: string, bn: string): TypeComparison {
  if (a.group !== b.group) {
    return incompatible(`${an} -> ${bn} changes the wire type; the protobuf guide lists no compatibility for it`);
  }
  if (a.group === "varint") {
    if (an === "bool") return widening(`${an} -> ${bn}: every bool value (0/1) fits`);
    if (bn === "bool") return narrowing(`${an} -> ${bn}: larger values are reduced to a bool`);
    if (a.unsigned !== b.unsigned) {
      return undecidable(`${an} -> ${bn} reinterprets the sign of the same varint (value-dependent)`);
    }
  }
  if (a.group === "varint" || a.group === "zigzag") {
    return b.bits > a.bits
      ? widening(`${an} -> ${bn}: wider integer of the same encoding (old values keep their value)`)
      : narrowing(`${an} -> ${bn}: narrower integer; larger values are truncated`);
  }
  if (a.group === "len") {
    return an === "string"
      ? widening("string -> bytes: every string is valid bytes")
      : undecidable("bytes -> string is compatible only while the bytes are valid UTF-8");
  }
  return undecidable(`${an} -> ${bn} reinterprets the signedness of a fixed-width value`);
}

export function compareProtobufTypes(before: string, after: string): TypeComparison {
  const a = parseField(before);
  const b = parseField(after);
  if (a.repeated === b.repeated && a.element === b.element) return EQUAL_TYPES;
  if (a.isMap || b.isMap) {
    return undecidable("map field types are beyond the bounded parser (serializer unknown)");
  }
  if (a.repeated !== b.repeated) {
    return undecidable("singular <-> repeated is wire-compatible only for some field kinds (not generally for numerics)");
  }
  const aScalar = SCALARS.get(a.element);
  const bScalar = SCALARS.get(b.element);
  if (aScalar !== undefined && bScalar !== undefined) {
    return compareScalars(aScalar, bScalar, a.element, b.element);
  }
  if (aScalar === undefined && bScalar === undefined) {
    return undecidable(`${a.element} -> ${b.element}: a named (enum/message) type changed; its shape is not resolved here`);
  }
  const scalar = aScalar ?? bScalar;
  if (scalar !== undefined && NEVER_NAMED.has(scalar.group)) {
    return incompatible("a fixed-width/zigzag scalar can never be an enum or a message on the wire");
  }
  return undecidable("a scalar changed to or from a named type; enum vs message is not resolved here");
}
