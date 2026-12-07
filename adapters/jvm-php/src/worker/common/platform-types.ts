/**
 * The simple names that a source file can write without importing or declaring them: the types of the packages every file of
 * the language imports. A name outside this list that the request does not declare and the file does not import may be a type
 * variable, a member type inherited from a supertype outside the request, or a type of a file that was not analyzed, so it is
 * not shown to be one type wherever it is written (see `sameSignature`).
 *
 * Java: `java.lang` (JLS 7.3, 7.5.5), https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/lang/package-summary.html.
 * Kotlin: the default imports `kotlin.*`, `kotlin.collections.*`, `kotlin.annotation.*`, `kotlin.ranges.*`, `kotlin.sequences.*`,
 * `kotlin.text.*`, `kotlin.io.*`, `kotlin.comparisons.*`, `java.lang.*` and `kotlin.jvm.*`
 * (https://kotlinlang.org/docs/packages.html#default-imports); the list is the types of those packages that a parameter commonly names.
 */

const JAVA_LANG: readonly string[] = [
  "Appendable", "ArithmeticException", "ArrayIndexOutOfBoundsException", "ArrayStoreException", "AssertionError", "AutoCloseable",
  "Boolean", "Byte", "CharSequence", "Character", "Class", "ClassCastException", "ClassLoader", "ClassNotFoundException", "Cloneable",
  "CloneNotSupportedException", "Comparable", "Deprecated", "Double", "Enum", "Error", "Exception", "Float", "FunctionalInterface",
  "IllegalArgumentException", "IllegalStateException", "IndexOutOfBoundsException", "InheritableThreadLocal", "Integer",
  "InterruptedException", "Iterable", "Long", "Math", "Module", "NegativeArraySizeException", "NoSuchFieldException",
  "NoSuchMethodException", "NullPointerException", "Number", "NumberFormatException", "Object", "Override", "Package", "Process",
  "ProcessBuilder", "Readable", "Record", "ReflectiveOperationException", "Runnable", "Runtime", "RuntimeException", "SafeVarargs",
  "SecurityException", "Short", "StackTraceElement", "StrictMath", "String", "StringBuffer", "StringBuilder", "SuppressWarnings",
  "System", "Thread", "ThreadGroup", "ThreadLocal", "Throwable", "UnsupportedOperationException", "Void",
];

const KOTLIN_DEFAULT: readonly string[] = [
  "Any", "Nothing", "Unit", "Boolean", "Byte", "Short", "Int", "Long", "Float", "Double", "Char", "String", "CharSequence", "Number",
  "Array", "BooleanArray", "ByteArray", "ShortArray", "IntArray", "LongArray", "FloatArray", "DoubleArray", "CharArray", "Comparable",
  "Throwable", "Exception", "Iterable", "Iterator", "Collection", "List", "Set", "Map", "MutableIterable", "MutableIterator",
  "MutableCollection", "MutableList", "MutableSet", "MutableMap", "Pair", "Triple", "Sequence", "Function", "Lazy", "Result", "Regex",
  "IntRange", "LongRange", "CharRange", "Enum", "Annotation",
];

const JAVA_NAMES: ReadonlySet<string> = new Set(JAVA_LANG);
const KOTLIN_NAMES: ReadonlySet<string> = new Set([...KOTLIN_DEFAULT, ...JAVA_LANG]);

/** True when `name` (a simple name) is a type of the packages that every file of `language` imports. */
export function isPlatformType(language: string, name: string): boolean {
  return (language === "kotlin" ? KOTLIN_NAMES : JAVA_NAMES).has(name);
}

/**
 * The member types of the library supertypes that the language gives a type without a written supertype. Every enum extends `java.lang.Enum` (JLS 8.9),
 * whose "Nested Class Summary" lists `Enum.EnumDesc` (since Java 12; https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/lang/Enum.html); the
 * interfaces it implements (`Comparable`, `java.lang.constant.Constable`, `java.io.Serializable`) and `java.lang.Object` and `java.lang.Record` list none.
 */
export const JAVA_LANG_ENUM_MEMBER_TYPES: ReadonlySet<string> = new Set(["EnumDesc"]);
