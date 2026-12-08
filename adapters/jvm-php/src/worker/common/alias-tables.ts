/**
 * The type aliases of a request (Kotlin): a classifier that has no node. Each table is built on the first question about it and holds at most one string per alias
 * of the request.
 */
import type { OutlineFile } from "../types.js";

/** The separator of the parts of a key (an owner and a name). */
const NUL = String.fromCharCode(0);

export class AliasTables {
  private topLevelNames: Set<string> | undefined;
  private packageAliases: Set<string> | undefined;
  private nestedAliases: Set<string> | undefined;
  private aliasNames: Set<string> | undefined;

  constructor(private readonly files: () => readonly OutlineFile[]) {}

  /** A file of the request declares a type alias `name` in the package `namespace`. */
  inPackage(namespace: string, name: string): boolean {
    if (this.packageAliases === undefined) {
      const names = new Set<string>();
      for (const file of this.files()) for (const alias of file.typeAliases ?? []) names.add(`${file.namespace}${NUL}${alias}`);
      this.packageAliases = names;
    }
    return this.packageAliases.has(`${namespace}${NUL}${name}`);
  }

  /** A type alias of the request, top-level or nested, has the simple name `name` (a property or a constant of that name is not one). */
  anywhere(name: string): boolean {
    if (this.aliasNames === undefined) {
      const names = new Set<string>();
      for (const file of this.files()) {
        for (const alias of file.typeAliases ?? []) names.add(alias);
        for (const declared of file.nestedTypeAliases ?? []) names.add(declared.slice(declared.indexOf(NUL) + 1));
      }
      this.aliasNames = names;
    }
    return this.aliasNames.has(name);
  }

  /** A top-level property, constant or type alias, or a nested type alias, has the simple name `name`. */
  topLevel(name: string): boolean {
    if (this.topLevelNames === undefined) {
      const names = new Set<string>();
      for (const file of this.files()) {
        for (const declared of file.topLevelNames ?? []) names.add(declared);
        for (const declared of file.nestedTypeAliases ?? []) names.add(declared.slice(declared.indexOf(NUL) + 1));
      }
      this.topLevelNames = names;
    }
    return this.topLevelNames.has(name);
  }

  /** The type with qualified name `owner` declares a nested type alias `name` (an alias declared in a body has no owner and is not listed). */
  nested(owner: string, name: string): boolean {
    if (this.nestedAliases === undefined) {
      const aliases = new Set<string>();
      for (const file of this.files()) for (const declared of file.nestedTypeAliases ?? []) if (!declared.startsWith(NUL)) aliases.add(declared);
      this.nestedAliases = aliases;
    }
    return this.nestedAliases.size > 0 && this.nestedAliases.has(`${owner}${NUL}${name}`);
  }
}
