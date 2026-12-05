import {
  EQUAL_TYPES,
  incompatible,
  narrowing,
  widening,
  type TypeComparison,
} from "./type-relation.js";

/**
 * GraphQL type references (`[String!]!`) compared wrapper by wrapper.
 *
 * The comparison is an iterative peel loop over index bounds — never
 * recursion and never a copy per layer — so a hostile `[[[[…` string of any
 * length costs linear time and constant stack. Value-set semantics: dropping a
 * non-null (`String!` -> `String`) widens (null becomes valid); adding it
 * narrows. Named-type changes and list/non-list changes are incompatible
 * (GraphQL has no schema-level coercion between named types).
 */

function withoutWhitespace(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r" && ch !== ",") out += ch;
  }
  return out;
}

export function compareGraphqlTypes(before: string, after: string): TypeComparison {
  const a = withoutWhitespace(before);
  const b = withoutWhitespace(after);
  if (a === b) return EQUAL_TYPES;

  let widened = false;
  let narrowed = false;
  let aStart = 0;
  let aEnd = a.length;
  let bStart = 0;
  let bEnd = b.length;

  for (;;) {
    const aNonNull = aEnd > aStart && a.charAt(aEnd - 1) === "!";
    const bNonNull = bEnd > bStart && b.charAt(bEnd - 1) === "!";
    if (aNonNull) aEnd -= 1;
    if (bNonNull) bEnd -= 1;
    if (aNonNull && !bNonNull) widened = true;
    else if (!aNonNull && bNonNull) narrowed = true;

    const aList = aEnd - aStart >= 2 && a.charAt(aStart) === "[" && a.charAt(aEnd - 1) === "]";
    const bList = bEnd - bStart >= 2 && b.charAt(bStart) === "[" && b.charAt(bEnd - 1) === "]";
    if (aList !== bList) {
      return incompatible("a list type became a non-list type (or the reverse)");
    }
    if (!aList) {
      if (a.slice(aStart, aEnd) !== b.slice(bStart, bEnd)) {
        return incompatible("the named type changed");
      }
      break;
    }
    aStart += 1;
    aEnd -= 1;
    bStart += 1;
    bEnd -= 1;
  }

  if (widened && narrowed) {
    return incompatible("nullability was relaxed on one wrapper level and tightened on another");
  }
  if (widened) return widening("non-null was relaxed to nullable");
  if (narrowed) return narrowing("nullable was tightened to non-null");
  return EQUAL_TYPES;
}
