/**
 * The member types of a class or interface, found the way they are stored. The name of a member type is `owner.name`, with a dot in every language that has member types;
 * a reader cuts a qualified name that is longer than `MAX_QUALIFIED_NAME_CHARS` and keeps it under a key that holds a digest, so the concatenation of the name of the owner
 * and the written name is no longer the key of the member (JLS 6.4.1: the member types of the nearest class come before everything farther, so a member that is missed lets
 * a farther type of the name be taken). The simple name of a member is bounded the way the reader of the language bounds a declared name: Java keeps it whole up to
 * `MAX_QUALIFIED_NAME_CHARS`, Kotlin cuts it at `MAX_NAME_CHARS` and writes a digest after the cut. The concatenation is the key of the member only when the reader kept the
 * simple name as it was written and the whole fits (`concatenationIsKey`: a Kotlin name of 201 characters or more is never a direct key). Any other lookup is made through
 * the link from the member to its owner: the parent of a member is the qualified name of its owner, cut the same way, and the simple name is looked up as the reader keeps it
 * (`declaredForm`). A name that is cut already is the key as it stands: it is never cut a second time.
 * PHP has no member types: a class is never declared inside another, so a class name written in a class is never read as a member of it.
 */
import { MAX_NAME_CHARS, MAX_QUALIFIED_NAME_CHARS } from "../limits.js";
import { boundedName, isCutName, sanitizeText } from "../names.js";
import type { SymbolDecl } from "../types.js";
import type { SymbolEntry, TypeResolution } from "./entries.js";

/** What the lookups ask of the symbol index. */
export interface MemberTypeIndex {
  readonly settings: { readonly language?: string };
  lookupTypes(qualifiedName: string): SymbolEntry[];
  membersOf(owner: string, name: string): readonly SymbolEntry[];
}

/** The separator between an owner and one of its member types in the qualified name of the member; what separates a namespace has no part in it. */
const MEMBER_SEPARATOR = ".";

function isTypeDecl(symbol: SymbolDecl): boolean {
  return symbol.kind === "Class" || symbol.kind === "Interface";
}

/** True when the language of the index has types declared inside types (Java and Kotlin; PHP has none). */
function hasMemberTypes(index: MemberTypeIndex): boolean {
  return index.settings.language !== "php";
}

/** The simple name of a member as the reader of the language keeps it when it declares it. */
function declaredForm(index: MemberTypeIndex, name: string): string {
  return isCutName(name) ? name : boundedName(name, simpleNameBound(index.settings.language));
}

/** The longest simple name that the reader of the language keeps as it was written (a longer one is cut). */
function simpleNameBound(language: string | undefined): number {
  return language === "kotlin" ? MAX_NAME_CHARS : MAX_QUALIFIED_NAME_CHARS;
}

/**
 * True when `owner.name` is a key that the reader of `language` kept as it is: neither the owner nor the name was cut, the reader keeps a simple name of this length whole
 * (Kotlin cuts at `MAX_NAME_CHARS`, so a written name of 201 characters or more is not the name that was declared), and the concatenation fits.
 */
export function concatenationIsKey(language: string | undefined, ownerName: string, name: string): boolean {
  return (
    !isCutName(ownerName) && !isCutName(name) && name.length <= simpleNameBound(language) && ownerName.length + 1 + name.length <= MAX_QUALIFIED_NAME_CHARS && sanitizeText(name) === name
  );
}

/** What the nested lookup asks of the symbol index. */
export interface NestedTypeIndex extends MemberTypeIndex {
  typeAt(qualifiedName: string, from?: SymbolEntry): TypeResolution | undefined;
  memberTypeAt(owner: SymbolEntry, name: string, from?: SymbolEntry): TypeResolution | undefined;
}

/**
 * The type that the written name `name` (one or more segments) stands for as a nested type of `outer`: `typeAt` of the concatenated name when that is the key the reader
 * kept, otherwise the segments are followed one member type at a time through their links to the owner.
 */
export function nestedTypeOf(index: NestedTypeIndex, outer: SymbolEntry, name: string, from: SymbolEntry): TypeResolution | undefined {
  if (!hasMemberTypes(index)) return undefined;
  if (concatenationIsKey(index.settings.language, outer.symbol.qualifiedName, name)) return index.typeAt(`${outer.symbol.qualifiedName}${MEMBER_SEPARATOR}${name}`, from);
  let current: TypeResolution | undefined;
  let owner: SymbolEntry = outer;
  for (const segment of name.split(MEMBER_SEPARATOR)) {
    current = index.memberTypeAt(owner, segment, from);
    if (current?.kind !== "inset") return current;
    owner = current.entry;
  }
  return current;
}

/** The member types named `name` (one segment) that `owner` declares itself, not the ones it inherits. */
export function memberTypesNamed(index: MemberTypeIndex, owner: SymbolEntry, name: string): SymbolEntry[] {
  if (!hasMemberTypes(index)) return [];
  const ownerName = owner.symbol.qualifiedName;
  if (concatenationIsKey(index.settings.language, ownerName, name)) return index.lookupTypes(`${ownerName}${MEMBER_SEPARATOR}${name}`);
  // Local types are members of the method that holds them, not of the class, and are never read through the owner.
  return index.membersOf(ownerName, declaredForm(index, name)).filter((member) => isTypeDecl(member.symbol) && member.symbol.visible === undefined);
}

/**
 * The classes and interfaces that a file declares under each simple name (every nesting, local ones too) and the type variables of its declarations, built once per
 * file: "is that name declared anywhere in the file" is one lookup.
 */
export class FileTypeNames {
  private readonly tables = new Map<string, { readonly types: Map<string, number>; readonly variables: Set<string> }>();

  count(file: { readonly path: string; readonly symbols: readonly SymbolDecl[] }, name: string): { readonly types: number; readonly variable: boolean } {
    let table = this.tables.get(file.path);
    if (table === undefined) {
      const types = new Map<string, number>();
      const variables = new Set<string>();
      for (const symbol of file.symbols) {
        if (isTypeDecl(symbol)) types.set(symbol.name, (types.get(symbol.name) ?? 0) + 1);
        for (const variable of symbol.typeVariables ?? []) variables.add(variable.name);
      }
      table = { types, variables };
      this.tables.set(file.path, table);
    }
    return { types: table.types.get(name) ?? 0, variable: table.variables.has(name) };
  }
}

/**
 * The qualified names of the types that declare a member type under each simple name, built from the members of every owner on the first question: "which classes declare a
 * member type of this name" is one lookup, so a read of a name that no class declares as a member type asks no class. The table follows the rule of `memberTypesNamed`: a local
 * type is no member of the class around it. A name that the reader cut before the question, or rewrote, is not answered (the lookup of such a name goes through links, see `memberTypesNamed`).
 */
export class MemberTypeOwners {
  private table: Map<string, string[]> | undefined;

  constructor(
    private readonly membersByOwner: () => ReadonlyMap<string, ReadonlyMap<string, readonly SymbolEntry[]>>,
    private readonly fold: (name: string) => string,
    private readonly language: () => string | undefined,
  ) {}

  /** The key under which the table holds the name, or `undefined` when the table cannot answer for it (see the header). */
  keyOf(name: string): string | undefined {
    const language = this.language();
    if (language === "php") return undefined;
    // The table is keyed by the simple name as the reader keeps it: Java keeps up to `MAX_QUALIFIED_NAME_CHARS` whole, Kotlin cuts at `MAX_NAME_CHARS`, so a longer written
    // Kotlin name is asked under its cut form. A name that is cut already, or that holds a character the reader removes, is not answered.
    if (isCutName(name) || sanitizeText(name) !== name) return undefined;
    return this.fold(language === "kotlin" && name.length > MAX_NAME_CHARS ? boundedName(name, MAX_NAME_CHARS) : name);
  }

  /** The keys of the member types that the type with the qualified name `owner` declares itself (a local type is no member of the class around it). */
  declaredBy(owner: string): string[] {
    if (this.language() === "php") return [];
    const keys: string[] = [];
    for (const [key, entries] of this.membersByOwner().get(owner) ?? []) if (entries.some((entry) => isTypeDecl(entry.symbol) && entry.symbol.visible === undefined)) keys.push(key);
    return keys;
  }

  of(name: string): readonly string[] | undefined {
    if (this.language() === "php") return [];
    const key = this.keyOf(name);
    if (key === undefined) return undefined;
    if (this.table === undefined) {
      const table = new Map<string, string[]>();
      for (const [owner, byName] of this.membersByOwner()) {
        for (const [key, entries] of byName) {
          if (!entries.some((entry) => isTypeDecl(entry.symbol) && entry.symbol.visible === undefined)) continue;
          const owners = table.get(key);
          if (owners === undefined) table.set(key, [owner]);
          else owners.push(owner);
        }
      }
      this.table = table;
    }
    return this.table.get(key) ?? [];
  }
}
