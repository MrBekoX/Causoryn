/**
 * The top-level functions that every Kotlin file can call without importing them: the functions of the default imports
 * (`kotlin.*`, `kotlin.annotation.*`, `kotlin.collections.*`, `kotlin.comparisons.*`, `kotlin.io.*`, `kotlin.ranges.*`,
 * `kotlin.sequences.*`, `kotlin.text.*`, `java.lang.*`, `kotlin.jvm.*`; https://kotlinlang.org/docs/packages.html#default-imports)
 * that are not extensions. They come last in the order of a call without a receiver (Kotlin specification, Overload
 * resolution, Call without an explicit receiver, step 3: explicit imports, the package, star imports, then the implicit
 * imports), so a declaration of the request that takes the name and argument count of one of them is proven only when the
 * arguments cannot select the library function: that needs the types of the arguments, which the worker does not read.
 *
 * Each entry is the smallest and the largest argument count the library functions of the name take (`Infinity` for a
 * `vararg`); the classes of these packages are `isPlatformType`. The extension functions are `DEFAULT_IMPORT_EXTENSIONS`.
 *
 * Source: the function lists of the Kotlin standard library reference,
 * https://kotlinlang.org/api/core/kotlin-stdlib/kotlin/ (`TODO`, `arrayOf`, `arrayOfNulls`, `assert`, `check`, `checkNotNull`,
 * `emptyArray`, `enumValueOf`, `enumValues`, `error`, `lazy`, `lazyOf`, `repeat`, `require`, `requireNotNull`, `run`,
 * `runCatching`, `synchronized`, `with` and the `...ArrayOf` functions),
 * https://kotlinlang.org/api/core/kotlin-stdlib/kotlin.collections/ (`listOf`, `mutableListOf`, `arrayListOf`, `setOf`,
 * `mutableSetOf`, `hashSetOf`, `linkedSetOf`, `sortedSetOf`, `mapOf`, `mutableMapOf`, `hashMapOf`, `linkedMapOf`,
 * `sortedMapOf`, `emptyList`, `emptySet`, `emptyMap`, `listOfNotNull`, `setOfNotNull`, `buildList`, `buildSet`, `buildMap`),
 * https://kotlinlang.org/api/core/kotlin-stdlib/kotlin.comparisons/ (`compareBy`, `compareByDescending`, `compareValues`,
 * `compareValuesBy`, `maxOf`, `minOf`, `naturalOrder`, `reverseOrder`, `nullsFirst`, `nullsLast`),
 * https://kotlinlang.org/api/core/kotlin-stdlib/kotlin.io/ (`print`, `println`, `readLine`, `readln`, `readlnOrNull`),
 * https://kotlinlang.org/api/core/kotlin-stdlib/kotlin.sequences/ (`sequence`, `sequenceOf`, `emptySequence`,
 * `generateSequence`, `iterator`) and https://kotlinlang.org/api/core/kotlin-stdlib/kotlin.text/ (`buildString`).
 */

const MANY = Number.POSITIVE_INFINITY;

const DEFAULT_FUNCTIONS: ReadonlyMap<string, readonly [number, number]> = new Map([
  ["TODO", [0, 1]],
  ["arrayOf", [0, MANY]],
  ["arrayOfNulls", [1, 1]],
  ["assert", [1, 2]],
  ["check", [1, 2]],
  ["checkNotNull", [1, 2]],
  ["emptyArray", [0, 0]],
  ["enumValueOf", [1, 1]],
  ["enumValues", [0, 0]],
  ["error", [1, 1]],
  ["lazy", [1, 2]],
  ["lazyOf", [1, 1]],
  ["repeat", [2, 2]],
  ["require", [1, 2]],
  ["requireNotNull", [1, 2]],
  ["run", [1, 1]],
  ["runCatching", [1, 1]],
  ["synchronized", [2, 2]],
  ["with", [2, 2]],
  ["booleanArrayOf", [0, MANY]],
  ["byteArrayOf", [0, MANY]],
  ["charArrayOf", [0, MANY]],
  ["doubleArrayOf", [0, MANY]],
  ["floatArrayOf", [0, MANY]],
  ["intArrayOf", [0, MANY]],
  ["longArrayOf", [0, MANY]],
  ["shortArrayOf", [0, MANY]],
  ["listOf", [0, MANY]],
  ["mutableListOf", [0, MANY]],
  ["arrayListOf", [0, MANY]],
  ["setOf", [0, MANY]],
  ["mutableSetOf", [0, MANY]],
  ["hashSetOf", [0, MANY]],
  ["linkedSetOf", [0, MANY]],
  ["sortedSetOf", [0, MANY]],
  ["mapOf", [0, MANY]],
  ["mutableMapOf", [0, MANY]],
  ["hashMapOf", [0, MANY]],
  ["linkedMapOf", [0, MANY]],
  ["sortedMapOf", [0, MANY]],
  ["emptyList", [0, 0]],
  ["emptySet", [0, 0]],
  ["emptyMap", [0, 0]],
  ["listOfNotNull", [0, MANY]],
  ["setOfNotNull", [0, MANY]],
  ["buildList", [1, 2]],
  ["buildSet", [1, 2]],
  ["buildMap", [1, 2]],
  ["compareBy", [0, MANY]],
  ["compareByDescending", [1, 2]],
  ["compareValues", [2, 2]],
  ["compareValuesBy", [2, MANY]],
  ["maxOf", [2, MANY]],
  ["minOf", [2, MANY]],
  ["naturalOrder", [0, 0]],
  ["reverseOrder", [0, 0]],
  ["nullsFirst", [0, 1]],
  ["nullsLast", [0, 1]],
  ["print", [1, 1]],
  ["println", [0, 1]],
  ["readLine", [0, 0]],
  ["readln", [0, 0]],
  ["readlnOrNull", [0, 0]],
  ["sequence", [1, 1]],
  ["sequenceOf", [0, MANY]],
  ["emptySequence", [0, 0]],
  ["generateSequence", [1, 2]],
  ["iterator", [1, 1]],
  ["buildString", [1, 2]],
]);

/** True when a default-imported function of Kotlin is called `name` and takes `arity` arguments (`-1`: not countable). */
export function isDefaultImportFunction(name: string, arity: number): boolean {
  const range = DEFAULT_FUNCTIONS.get(name);
  if (range === undefined) return false;
  return arity < 0 || (arity >= range[0] && arity <= range[1]);
}
