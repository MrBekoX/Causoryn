/**
 * Whether JUnit Jupiter runs a concrete class as a test class (junit-jupiter-engine `TestClassPredicates` and `ClassSelectorResolver`). A class that inherits a test from an abstract class or an
 * interface runs it only when Jupiter accepts the class itself:
 *  - a top-level class, or a static member class that is not `private`, is a standalone test class (`isValidStandaloneTestClass`: not private, not local, not inner, not anonymous);
 *  - an inner (non-static) member class is run only when it is annotated `@Nested` (`validateNestedTestClass`: not private, inner), and then only through an enclosing class that Jupiter runs;
 *  - a local class, an anonymous class and a `private` member class are never run (`must not be private`, `must not be a local class`, `must not be an inner class unless annotated with @Nested`).
 * Kotlin has the same shapes: a nested class is static, an `inner` class is not, a `private` class at the top level is package-private in the bytecode.
 */
import { UNREAD_ANNOTATION } from "./annotation-evidence.js";
import { resolveAnnotation } from "./test-annotations.js";
import type { SymbolEntry, SymbolIndex } from "./symbols.js";

const NESTED = "org.junit.jupiter.api.Nested";

function lastSegment(name: string): string {
  return name.slice(name.lastIndexOf(".") + 1);
}

/** Most enclosing types looked at. */
const MAX_ENCLOSING = 32;

/** Whether the annotations of the class `entry` prove `@Nested`: `yes`, `no`, or `maybe` (a name that may be it, a composed annotation type that mentions it, annotations that were not read). */
function nestedOf(index: SymbolIndex, entry: SymbolEntry): "yes" | "maybe" | "no" {
  let answer: "maybe" | "no" = "no";
  for (const annotation of entry.symbol.annotations ?? []) {
    if (annotation.name === UNREAD_ANNOTATION) {
      answer = "maybe";
      continue;
    }
    const target = resolveAnnotation(index, entry, annotation.name, entry.file.imports);
    if (target.kind === "declared") {
      // A composed annotation type that is annotated `@Nested` makes the class one.
      if ((target.entry.symbol.annotations ?? []).some((meta) => lastSegment(meta.name) === "Nested" || meta.name === UNREAD_ANNOTATION)) answer = "maybe";
      continue;
    }
    if (!target.names.includes(NESTED)) continue;
    if (target.proven || target.names.length === 1) return "yes";
    answer = "maybe";
  }
  return answer;
}

/** `yes` when Jupiter runs the concrete class `entry` as a test class, `no` when it never does, `maybe` when that rests on something that is not read. */
export function jupiterRuns(index: SymbolIndex, entry: SymbolEntry, depth = 0): "yes" | "maybe" | "no" {
  const symbol = entry.symbol;
  if (symbol.visible !== undefined || symbol.local === true || symbol.annotationType === true) return "no";
  if (symbol.parent === undefined) return "yes";
  if (symbol.access === "private") return "no";
  if (symbol.instanceMember !== true && symbol.inner !== true) return "yes";
  // An inner class is run only as a `@Nested` class, through an enclosing class that Jupiter runs as well.
  const nested = nestedOf(index, entry);
  if (nested === "no") return "no";
  const outer = index.entryOf(entry.file.path, symbol.parent);
  if (outer === undefined || depth >= MAX_ENCLOSING) return "maybe";
  const around = jupiterRuns(index, outer, depth + 1);
  if (around === "no") return "no";
  return nested === "yes" && around === "yes" && outer.symbol.abstractType !== true ? "yes" : "maybe";
}
