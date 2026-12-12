/**
 * Implicit members and library supertypes that Kotlin gives enum classes, annotation classes,
 * data classes, and data objects without explicit declarations.
 */
import type { ImplicitMember } from "../types.js";

/** Members of `kotlin.Enum` and enum statics (Kotlin specification, Declarations, Enum class declaration). */
export const ENUM_IMPLICIT_MEMBERS: readonly ImplicitMember[] = [
  { name: "values", arity: 0, isStatic: true },
  { name: "valueOf", arity: 1, isStatic: true },
  { name: "entries", arity: -1, isStatic: true },
  { name: "name", arity: -1 },
  { name: "ordinal", arity: -1 },
  { name: "compareTo", arity: 1 },
  { name: "clone", arity: 0 },
];

/** Library supertypes of every enum class and annotation class (see `SymbolDecl.libraryBases`). */
export const ENUM_LIBRARY_BASES: readonly string[] = ["Enum", "Comparable", "Serializable"];
export const ANNOTATION_LIBRARY_BASES: readonly string[] = ["Annotation"];

/** Generated members of a Kotlin data class or data object (Kotlin specification, Declarations, Data class declaration). */
export function dataImplicitMembers(parameters: number, dataObject: boolean): readonly ImplicitMember[] {
  const generated: readonly ImplicitMember[] = [
    { name: "equals", arity: 1, generated: true, ...(dataObject ? {} : { replaceable: true as const }) },
    { name: "hashCode", arity: 0, generated: true, ...(dataObject ? {} : { replaceable: true as const }) },
    { name: "toString", arity: 0, generated: true, replaceable: true },
  ];
  if (dataObject) return generated;
  return [{ name: "copy", arity: -1 }, ...Array.from({ length: parameters }, (_unused, at): ImplicitMember => ({ name: `component${String(at + 1)}`, arity: 0 })), ...generated];
}
