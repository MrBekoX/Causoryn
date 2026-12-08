/**
 * TestNG's `@Ignore` (org.testng.annotations.Ignore). `IgnoreListener.transform` disables a test whose method carries it, whose declaring class or one of the superclasses of that class carries
 * it (`ReflectionHelper.findAnnotation`), and whose package or one of the parent packages carries it (a `package-info.java`). The class that runs the method counts as well, so an inherited
 * test is ignored through a subclass that carries it; the class that declares the method still runs it.
 */
import type { OutlineFile, RouteAnnotation, TestDecl } from "../types.js";
import type { Hierarchy } from "./hierarchy.js";
import { resolveAnnotation } from "./test-annotations.js";
import type { SymbolEntry, SymbolIndex } from "./symbols.js";

const IGNORE = "org.testng.annotations.Ignore";
const PACKAGE_INFO = "package-info.java";

function lastSegment(name: string): string {
  return name.slice(name.lastIndexOf(".") + 1);
}

/** The answer for one declaration: its annotations hold TestNG's `@Ignore` (`yes`), may hold it (`maybe`: a name that two wildcard imports could give), or do not. */
function carriesIgnore(index: SymbolIndex, entry: SymbolEntry, annotations: readonly RouteAnnotation[] | undefined): "yes" | "maybe" | "no" {
  let result: "yes" | "maybe" | "no" = "no";
  for (const annotation of annotations ?? []) {
    if (lastSegment(annotation.name) !== "Ignore") continue;
    const target = resolveAnnotation(index, entry, annotation.name, entry.file.imports);
    if (target.kind !== "external" || !target.names.includes(IGNORE)) continue;
    if (target.proven || target.names.length === 1) return "yes";
    result = "maybe";
  }
  return result;
}

const PACKAGE_INFOS = new WeakMap<SymbolIndex, ReadonlySet<string>>();

/** The packages that have a `package-info.java` in the request: its annotations are not read. */
function packagesWithInfo(index: SymbolIndex): ReadonlySet<string> {
  let known = PACKAGE_INFOS.get(index);
  if (known === undefined) {
    known = new Set(index.files.filter((file) => file.path.split("/").pop() === PACKAGE_INFO || file.path.split("\\").pop() === PACKAGE_INFO).map((file) => file.namespace));
    PACKAGE_INFOS.set(index, known);
  }
  return known;
}

/** True when the package `namespace` or a parent package has a `package-info.java` in the request. */
function packageMayIgnore(index: SymbolIndex, namespace: string): boolean {
  const infos = packagesWithInfo(index);
  if (infos.size === 0) return false;
  for (let name = namespace; ; name = name.slice(0, name.lastIndexOf("."))) {
    if (infos.has(name)) return true;
    if (!name.includes(".")) return false;
  }
}

/**
 * Whether TestNG runs the test `test` of `file` despite `@Ignore` (`ownAnnotation`: the method carries a `@Test` itself): `no` when the method, its class or a superclass carries it, `maybe` when the answer rests on something not read (a name that
 * may or may not be TestNG's, an overload that may be the one carrying it, a `package-info.java`, a request that lacks files), `unaffected` otherwise.
 */
export function testngIgnore(index: SymbolIndex, hierarchy: Hierarchy, file: OutlineFile, test: TestDecl, ownAnnotation: boolean): "ignored" | "maybe" | "unaffected" {
  const methods = file.symbols.filter((symbol) => symbol.qualifiedName === test.qualifiedName && symbol.kind === "Method");
  let result: "ignored" | "maybe" | "unaffected" = "unaffected";
  const note = (answer: "yes" | "maybe" | "no", certain: boolean): void => {
    if (answer === "yes" && certain) result = "ignored";
    else if (answer !== "no" && result !== "ignored") result = "maybe";
  };
  // A method that is a test only through a class-level `@Test` has no annotation of its own for the listener to act on, so its `@Ignore` does nothing.
  for (const symbol of ownAnnotation ? methods : []) note(carriesIgnore(index, { symbol, file }, symbol.annotations), methods.length === 1);
  const owner = test.parent === undefined ? undefined : index.entryOf(file.path, test.parent);
  if (owner !== undefined) {
    for (const entry of [owner, ...hierarchy.superclassesOf(owner)]) note(carriesIgnore(index, entry, entry.symbol.annotations), true);
  }
  if (result === "unaffected" && (index.settings.incomplete === true || packageMayIgnore(index, file.namespace))) result = "maybe";
  return result;
}
