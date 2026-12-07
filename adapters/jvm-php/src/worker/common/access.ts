/**
 * Which declarations a type has as members, and which of them code at a given place may call. The
 * member lookup asks this for every declaration it meets, so a declaration that is not a member of the
 * type searched (it is not inherited) or that the caller may not reach is not a candidate and does not
 * stop the search: the language goes on to its next step, exactly as the specification does.
 *
 * - Java: JLS 6.6.1 (access), 8.2 (members: a private member is a member of its own class only,
 *   a package-access member is inherited only by a subclass of the same package), 8.4.8 and 9.4.1 (a
 *   static method of an interface is never inherited).
 * - Kotlin: Kotlin specification, Declarations, Declaration visibility (private in a class: visible
 *   inside that class, nested classes included, and not inherited for resolution; the private members of a
 *   companion object are also visible in the class that holds it; protected, internal and public members
 *   are inherited; internal is visible in the same module only). A private top-level declaration is
 *   visible in its file only. A request may hold several modules, and the worker is told no module
 *   boundaries, so the module is read from the Gradle and Maven layout (`<module>/src/<source set>/(kotlin|java)/...`,
 *   the prefix is what stands before the LAST such segment): two files with different prefixes are in different
 *   modules (the internal member is not visible); two with the same prefix are in one module when their source
 *   sets are the same or both associated with main (`main`, `test`, the source sets of the Multiplatform default hierarchy
 *   template: `commonMain`, `jvmMain`, `jvmTest`...); a custom source set or compilation (`integrationTest`, `jvmIntegrationTest`, a build
 *   variant) or a path without that layout leaves
 *   the module unknown (see `moduleRelation` and `unprovenInternal`).
 * - PHP: manual, Classes and Objects, Visibility (a private method is accessible only from the class that
 *   declares it, so never from code that is not inside a class; a private method of a trait becomes a
 *   private method of the class that uses it).
 *
 * What is not modelled stays visible to the uniqueness rule of `Hierarchy.lookupMembers`: overriding,
 * sub-interface defaults, abstract against concrete, trait conflicts. Protected access from a type that is
 * neither a subclass nor in the package is not checked, and neither is the package of a type between two
 * types in a chain (a package-access member is only compared with the package of the searched type).
 */
import type { SymbolDecl } from "../types.js";
import { entryKey, type SymbolEntry, type SymbolIndex } from "./symbols.js";

/** What the access rules read of a declaration. */
export type Declared = Pick<SymbolDecl, "access" | "isStatic">;

/** How the modules of two files relate: unknown when a path does not follow the Gradle or Maven layout. */
export type ModuleRelation = "same" | "different" | "unknown";

/** The module and the source set of a path that follows the layout `<module>/src/<source set>/(kotlin|java)/...`. */
interface ModulePath {
  readonly prefix: string;
  readonly set: string;
}

/** A source set directory: the segments `src/<name>/kotlin` or `src/<name>/java`, matched globally so that the last one is taken. */
const SOURCE_ROOT = /(?:^|\/)src\/([^/]+)\/(?:kotlin|java)\//gu;

/**
 * The module prefix of a path, and its source set: what stands before the LAST `/src/<source set>/kotlin/` (or `java/`)
 * segment, so a module kept under a `src/` folder (`src/core/src/main/kotlin/...`) is told from its sibling. `undefined` when
 * the path has no such segment.
 */
function moduleOf(path: string): ModulePath | undefined {
  let last: RegExpExecArray | undefined;
  for (const match of path.matchAll(SOURCE_ROOT)) last = match;
  if (last === undefined) return undefined;
  return { prefix: path.slice(0, last.index), set: last[1] as string };
}

/**
 * The source sets of the default hierarchy template of the Kotlin Gradle plugin (https://kotlinlang.org/docs/multiplatform-hierarchy.html,
 * "Default hierarchy template"): `common`, the targets (`jvm`, `js`, `wasmJs`, `wasmWasi`, `android` and the Kotlin/Native targets) and
 * the intermediate sets the template creates for them (`native`, `apple`, `ios`, `macos`, `tvos`, `watchos`, `linux`, `mingw`,
 * `androidNative`), each with a `Main` and a `Test` source set. The plugin associates the test compilation of a target with its main one,
 * so these sets are one module with `commonMain`. Android is the exception to the `Test` name: its test sets are `androidUnitTest` and
 * `androidInstrumentedTest`. Any other name (`jvmIntegrationTest`, a build variant, an intermediate set the build declares itself) is a
 * custom source set or compilation, which is not associated with main unless the build says so (`associateWith`, `dependsOn`).
 */
const DEFAULT_HIERARCHY_SETS: ReadonlySet<string> = new Set(
  [
    "common", "jvm", "js", "wasmJs", "wasmWasi", "native", "apple", "ios", "macos", "tvos", "watchos", "linux", "mingw", "androidNative",
    "iosArm64", "iosX64", "iosSimulatorArm64", "macosX64", "macosArm64", "tvosArm64", "tvosX64", "tvosSimulatorArm64", "watchosArm32",
    "watchosArm64", "watchosX64", "watchosSimulatorArm64", "watchosDeviceArm64", "linuxX64", "linuxArm64", "mingwX64", "androidNativeArm32",
    "androidNativeArm64", "androidNativeX86", "androidNativeX64",
  ].flatMap((name) => [`${name}Main`, `${name}Test`]).concat(["androidMain", "androidUnitTest", "androidInstrumentedTest"]),
);

/**
 * True for the source sets that the Kotlin Gradle plugin associates with the main compilation of a module, whose code sees the
 * internal declarations of main: `main` and `test`, and the Multiplatform default hierarchy (`commonMain`, `jvmMain`, `iosX64Test`...).
 * A custom source set or compilation (`integrationTest`, `jvmIntegrationTest`, a build variant) is not associated unless the build says
 * so, which the layout does not show.
 */
function associatedWithMain(set: string): boolean {
  return set === "main" || set === "test" || DEFAULT_HIERARCHY_SETS.has(set);
}

/** The direct traits of a type (PHP). */
export type TraitsOf = (entry: SymbolEntry) => readonly SymbolEntry[];

export class MemberAccess {
  constructor(
    private readonly index: SymbolIndex,
    private readonly traitsOf: TraitsOf,
  ) {}

  /** True when the language has visibility rules that this module models. */
  private get modelled(): boolean {
    const language = this.index.settings.language;
    return language === "java" || language === "kotlin" || language === "php";
  }

  /** The part of the calling place that decides access: the file and the innermost type that holds the call. Empty when no rule depends on it. */
  contextKey(from: SymbolEntry | undefined): string {
    if (from === undefined || !this.modelled) return "";
    return `${from.file.path}\u0000${this.index.enclosingTypes(from)[0]?.symbol.qualifiedName ?? ""}`;
  }

  /**
   * True when `member`, declared in the type `owner`, is a member of the type `start` that code in
   * `from` may call. `from` is the declaration that holds the call; `undefined` asks for membership only.
   */
  reaches(member: Declared, owner: SymbolEntry, start: SymbolEntry, from: SymbolEntry | undefined): boolean {
    const own = entryKey(owner) === entryKey(start);
    switch (this.index.settings.language) {
      case "java":
        return this.javaReaches(member, owner, start, from, own);
      case "kotlin":
        return this.kotlinReaches(member, owner, from, own);
      case "php":
        return member.access !== "private" || (this.phpOwn(owner, start) && (from === undefined || this.phpScopeIs(from, start)));
      default:
        return true;
    }
  }

  /** True when a top-level function may be called from `from`: a private one of Kotlin is visible in its file only, an internal one in its module. */
  functionVisible(entry: SymbolEntry, from: SymbolEntry | undefined): boolean {
    if (this.index.settings.language !== "kotlin" || from === undefined) return true;
    if (entry.symbol.access === "private") return entry.file.path === from.file.path;
    return entry.symbol.access !== "internal" || this.moduleRelation(entry.file.path, from.file.path) !== "different";
  }

  /** How the modules of the files `a` and `b` relate (see the header). */
  moduleRelation(a: string, b: string): ModuleRelation {
    if (a === b) return "same";
    const left = moduleOf(a);
    const right = moduleOf(b);
    if (left === undefined || right === undefined) return "unknown";
    if (left.prefix !== right.prefix) return "different";
    // Inside one module, source sets are one module only when the plugin associates them (a test source set sees the internal members of main).
    return left.set === right.set || (associatedWithMain(left.set) && associatedWithMain(right.set)) ? "same" : "unknown";
  }

  /**
   * True when one of `entries` is an internal declaration (Kotlin) whose module cannot be told from the layout
   * of the paths: it may be invisible to code in `from`, so that the language goes on to the next candidate.
   */
  unprovenInternal(entries: readonly SymbolEntry[], from: SymbolEntry): boolean {
    return (
      this.index.settings.language === "kotlin" &&
      entries.some((entry) => entry.symbol.access === "internal" && this.moduleRelation(entry.file.path, from.file.path) === "unknown")
    );
  }

  private kotlinReaches(member: Declared, owner: SymbolEntry, from: SymbolEntry | undefined, own: boolean): boolean {
    if (member.access === "private") return own && (from === undefined || this.kotlinInside(from, owner));
    return member.access !== "internal" || from === undefined || this.moduleRelation(owner.file.path, from.file.path) !== "different";
  }

  private javaReaches(decl: Declared, owner: SymbolEntry, start: SymbolEntry, from: SymbolEntry | undefined, own: boolean): boolean {
    if (decl.access === "private") return own && (from === undefined || this.sameOutermost(from, owner));
    if (!own && decl.isStatic === true && owner.symbol.kind === "Interface") return false;
    if (decl.access === "package") {
      const namespace = this.index.namespaceOf(owner);
      return (own || namespace === this.index.namespaceOf(start)) && (from === undefined || namespace === this.index.namespaceOf(from));
    }
    return true;
  }

  /** True when `a` and `b` lie in the same top-level class (JLS 6.6.1: a private member is accessible in the whole body of the top-level class that encloses its declaration). */
  private sameOutermost(a: SymbolEntry, b: SymbolEntry): boolean {
    const outermost = (entry: SymbolEntry): string | undefined => {
      const chain = this.index.enclosingTypes(entry);
      const top = chain[chain.length - 1] ?? (entry.symbol.kind === "Class" || entry.symbol.kind === "Interface" ? entry : undefined);
      return top === undefined ? undefined : entryKey(top);
    };
    const left = outermost(a);
    return left !== undefined && left === outermost(b);
  }

  /** True when `from` is inside `owner` (nested types included), or `owner` is a companion object and `from` is inside the class that holds it. */
  private kotlinInside(from: SymbolEntry, owner: SymbolEntry): boolean {
    const chain = this.index.enclosingTypes(from);
    const holder = owner.symbol.companion === true && owner.symbol.parent !== undefined ? this.index.entryOf(owner.file.path, owner.symbol.parent) : undefined;
    return chain.some((type) => entryKey(type) === entryKey(owner) || (holder !== undefined && entryKey(type) === entryKey(holder)));
  }

  /**
   * True when the class that holds the call in `from` is `start` (a private method is callable only in the scope of its class, never from the
   * global scope). Code in a trait runs in the class scope of the class that uses the trait, which the trait does not tell, so it may be
   * `start`: the call site caps what depends on it (`CallSite.memberScope` `trait`).
   */
  private phpScopeIs(from: SymbolEntry, start: SymbolEntry): boolean {
    const scope = this.index.enclosingTypes(from)[0];
    return scope !== undefined && (scope.symbol.trait === true || entryKey(scope) === entryKey(start));
  }

  /** True when `owner` is `start` or a trait that `start` uses, directly or through other traits: its private methods are private methods of `start`. */
  private phpOwn(owner: SymbolEntry, start: SymbolEntry): boolean {
    const target = entryKey(owner);
    const seen = new Set<string>([entryKey(start)]);
    if (target === entryKey(start)) return true;
    const queue: SymbolEntry[] = [start];
    for (let at = 0; at < queue.length; at += 1) {
      for (const trait of this.traitsOf(queue[at] as SymbolEntry)) {
        const key = entryKey(trait);
        if (seen.has(key)) continue;
        if (key === target) return true;
        seen.add(key);
        queue.push(trait);
      }
    }
    return false;
  }
}
