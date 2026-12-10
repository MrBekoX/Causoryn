/**
 * The Gradle and Maven layout of a path (`<module>/src/<source set>/(kotlin|java)/...`) and what a source set can see (Kotlin).
 *
 * A compilation sees its own source set and the source sets it depends on, and no others (Kotlin Gradle plugin, source sets and
 * compilations; Kotlin Multiplatform, hierarchical project structure, https://kotlinlang.org/docs/multiplatform-hierarchy.html):
 * `main` does not see `test`, a target source set (`jvmMain`) sees `commonMain` and the intermediate sets above it but not the sets of a
 * sibling target (`iosMain`), and a common source set sees no platform one. The test source set of a target is associated with its main
 * one and sees what main sees. This module reads the default hierarchy template; a custom source set, an explicit hierarchy that the
 * build declares itself (`dependsOn`), or a path without the layout, is not told here and answers `unknown`.
 * A path in another module (another prefix) answers `unknown` too: the module dependencies are not in the request.
 */

/** What a source set sees of another: yes, no, or not told by the layout. */
export type Sight = "yes" | "no" | "unknown";

/** The module and the source set of a path that follows the layout `<module>/src/<source set>/(kotlin|java)/...`. */
export interface ModulePath {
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
export function moduleOf(path: string): ModulePath | undefined {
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
export function associatedWithMain(set: string): boolean {
  return set === "main" || set === "test" || DEFAULT_HIERARCHY_SETS.has(set);
}


/** The parent of each source set of the default hierarchy template (https://kotlinlang.org/docs/multiplatform-hierarchy.html#default-hierarchy-template). */
const PARENT: Readonly<Record<string, string>> = {
  jvm: "common", js: "common", wasmJs: "common", wasmWasi: "common", android: "common", native: "common",
  apple: "native", linux: "native", mingw: "native", androidNative: "native",
  ios: "apple", macos: "apple", tvos: "apple", watchos: "apple",
  iosArm64: "ios", iosX64: "ios", iosSimulatorArm64: "ios", macosX64: "macos", macosArm64: "macos",
  tvosArm64: "tvos", tvosX64: "tvos", tvosSimulatorArm64: "tvos",
  watchosArm32: "watchos", watchosArm64: "watchos", watchosX64: "watchos", watchosSimulatorArm64: "watchos", watchosDeviceArm64: "watchos",
  linuxX64: "linux", linuxArm64: "linux", mingwX64: "mingw",
  androidNativeArm32: "androidNative", androidNativeArm64: "androidNative", androidNativeX86: "androidNative", androidNativeX64: "androidNative",
};

/** What a source set of the default hierarchy template is: the family it belongs to (`jvm`) and whether it is a main or a test set. */
interface TemplateSet {
  readonly family: string;
  readonly role: "main" | "test";
  /** The source set name, which tells apart `androidUnitTest` from `androidInstrumentedTest`. */
  readonly name: string;
}

function templateSet(name: string): TemplateSet | undefined {
  if (!DEFAULT_HIERARCHY_SETS.has(name)) return undefined;
  const match = /^(.+?)(Main|UnitTest|InstrumentedTest|Test)$/u.exec(name);
  if (match === null) return undefined;
  return { family: match[1] as string, role: match[2] === "Main" ? "main" : "test", name };
}

/** The family and the families above it in the template, nearest first (`ios`, `apple`, `native`, `common`). */
function familiesAbove(family: string): string[] {
  const chain: string[] = [];
  for (let at: string | undefined = family; at !== undefined && chain.length < 8; at = PARENT[at]) chain.push(at);
  return chain;
}

/** What code in `caller` sees of `decl`, which is another source set of the same module. */
function seesInModule(caller: string, decl: string): Sight {
  const left = caller === "main" || caller === "test" ? undefined : templateSet(caller);
  const right = decl === "main" || decl === "test" ? undefined : templateSet(decl);
  if (caller === "main" || caller === "test" || decl === "main" || decl === "test") {
    // The Gradle `main` and `test`: a test sees main; main sees no test; either with a Multiplatform set is a layout that is not told here.
    if ((caller === "main" || caller === "test") && (decl === "main" || decl === "test")) return caller === "test" || decl === "main" ? "yes" : "no";
    return "unknown";
  }
  if (left === undefined || right === undefined) return "unknown";
  // The Android instrumented tests do not see the common tests by default, and a build may add that relation by hand (Kotlin Multiplatform, "Android source
  // set layout", section "Check the relationship between Android and common tests", https://kotlinlang.org/docs/multiplatform/multiplatform-android-layout.html),
  // so what they see of a test set of another family is not told here.
  if (left.name === "androidInstrumentedTest" && right.role === "test" && right.family !== left.family) return "unknown";
  const above = familiesAbove(left.family);
  if (!above.includes(right.family)) return "no";
  if (right.role === "main") return "yes";
  // A test set is seen from a test set only, of the same family or above it; the two test sets of android do not see each other.
  if (left.role === "main") return "no";
  if (right.family === left.family) return right.name === left.name ? "yes" : "no";
  return "yes";
}

/** What code in the file `caller` sees of the declaration in the file `decl` (see the header). */
export function sourceSetSees(caller: string, decl: string): Sight {
  if (caller === decl) return "yes";
  const left = moduleOf(caller);
  const right = moduleOf(decl);
  if (left === undefined || right === undefined) return "unknown";
  if (left.prefix !== right.prefix) return "unknown";
  return left.set === right.set ? "yes" : seesInModule(left.set, right.set);
}
