/**
 * No per-call walk of a shared structure: the cost of a call must not grow with the size of a structure that the call does not name. Each shape has many calls and one large shared
 * structure (the supertype graph of the class that makes the calls, the imports of the file, the declarations of one name). It is run at two sizes of the structure (S) and two numbers of
 * calls (M), and the reads of the shared structures (see `read-meter.ts`) must have no S x M term: the walk of the structure is made once, charged to the work budget, and the answer is
 * kept, so an extra call costs the same however large the structure is. The guard is counted reads and counted budget steps, never time.
 *
 * The shapes are the per-call entry points of the call ladder (see the table in the header of `common/resolve-calls.ts` and the rows below). A new entry point that reads a shared structure
 * for each call fails here with its own shape, before any reviewer finds it by timing.
 */
import { describe, expect, it } from "vitest";
import {
  javaFieldReceiverCalls,
  javaMemberTypeProbes,
  javaOverloadedOwnerCalls,
  javaStaticImportCalls,
  javaStaticOnDemandCalls,
  javaStaticWildcardFieldCalls,
  javaWildcardReads,
  kotlinInternalAlternatives,
  kotlinLambdaExplicitCalls,
  kotlinSameNameTopLevelCalls,
  kotlinSameNameDeclarations,
  kotlinStarImportCalls,
  phpDeepMemberCalls,
  phpMagicCalls,
  phpProtectedConstructors,
  phpStaticInstanceCalls,
  type ShapeFile,
} from "./fixtures/tree-sitter/budget-shapes.js";
import { countReads, crossTerm, type ReadCount } from "./fixtures/tree-sitter/read-meter.js";

interface Row {
  /** The per-call entry point of the ladder that the shape drives. */
  readonly entry: string;
  readonly language: "java" | "kotlin" | "php";
  readonly build: (structure: number, calls: number) => ShapeFile[];
  /** Two sizes of the shared structure and two numbers of calls. */
  readonly structure: readonly [number, number];
  readonly calls: readonly [number, number];
}

const ROWS: readonly Row[] = [
  { entry: "Java: K.f() asks whether a static import on demand brings in a field K (FieldDoubts.mayBeField)", language: "java", build: javaStaticWildcardFieldCalls, structure: [20, 200], calls: [100, 400] },
  { entry: "Java: K.f() where a field K exists, class graph of the caller (FieldDoubts.reaches)", language: "java", build: (structure, calls) => javaFieldReceiverCalls(structure, 4, calls), structure: [10, 60], calls: [100, 400] },
  { entry: "Java: new T() in a class whose superclass has many methods named T (type name binding, memberTypesNamed)", language: "java", build: javaMemberTypeProbes, structure: [20, 200], calls: [100, 400] },
  { entry: "Java: f(1) in a class with many overloads of f (membersOf and allMembersOf of the owner of the caller)", language: "java", build: javaOverloadedOwnerCalls, structure: [20, 200], calls: [100, 400] },
  { entry: "Kotlin: f(1) with many top-level functions f of one package (lookupFunctions of the qualified name)", language: "kotlin", build: kotlinSameNameTopLevelCalls, structure: [20, 200], calls: [100, 400] },
  { entry: "Java: f() through single static imports (resolveUnqualified, static imports)", language: "java", build: javaStaticImportCalls, structure: [20, 200], calls: [100, 400] },
  { entry: "Java: f() through imports on demand of static members (staticSupply, onDemandRivals)", language: "java", build: javaStaticOnDemandCalls, structure: [20, 200], calls: [100, 400] },
  { entry: "Java: new T() with imports on demand (resolveConstruct, type name binding)", language: "java", build: javaWildcardReads, structure: [20, 200], calls: [100, 400] },
  { entry: "Kotlin: f() and T() with star imports (resolveUnqualified, Rivals)", language: "kotlin", build: kotlinStarImportCalls, structure: [20, 200], calls: [100, 400] },
  { entry: "Kotlin: f() with many same-name extensions and properties (Shadows, ValueDoubts)", language: "kotlin", build: kotlinSameNameDeclarations, structure: [20, 120], calls: [100, 400] },
  { entry: "Kotlin: Obj.f(1) inside a lambda with many same-name extension functions (Rivals.explicit, propertyCallable)", language: "kotlin", build: kotlinLambdaExplicitCalls, structure: [20, 200], calls: [100, 400] },
  { entry: "Kotlin: f() with internal alternatives of the name (capInternal, hasAlternative)", language: "kotlin", build: kotlinInternalAlternatives, structure: [20, 200], calls: [100, 400] },
  { entry: "PHP: B::x() with __callStatic and a large trait graph (magicTarget, conditional)", language: "php", build: (structure, calls) => phpMagicCalls(structure, 4, calls), structure: [8, 40], calls: [100, 400] },
  { entry: "PHP: new P() with protected constructors and a large trait graph (boundByCallerScope)", language: "php", build: (structure, calls) => phpProtectedConstructors(structure, 4, calls), structure: [8, 40], calls: [50, 200] },
  { entry: "PHP: $this->target() found at the last level of a large trait graph (ScopeCaps.conditional, pathIsConditional)", language: "php", build: (structure, calls) => phpDeepMemberCalls(structure, 3, calls), structure: [10, 60], calls: [100, 400] },
  { entry: "PHP: A::inst() on a non-static method, large interface graph of the caller (judgeCall, instanceOf)", language: "php", build: phpStaticInstanceCalls, structure: [30, 300], calls: [100, 400] },
];

/** The reads that one extra call may make because the structure is larger, when no step is charged for them: a constant, not a function of the structure. */
const FREE_CROSS_READS_PER_CALL = 2;

/** The reads that one charged step may stand for: a walk pays one step for each element it looks at, and looking at an element is a few reads. */
const READS_PER_STEP = 16;

async function counts(row: Row): Promise<{ readonly small: readonly [ReadCount, ReadCount]; readonly large: readonly [ReadCount, ReadCount] }> {
  const at = async (structure: number, calls: number): Promise<ReadCount> => countReads(row.language, row.build(structure, calls));
  const [s1, s2] = row.structure;
  const [m1, m2] = row.calls;
  return { small: [await at(s1, m1), await at(s1, m2)], large: [await at(s2, m1), await at(s2, m2)] };
}

describe("the call ladder has no S x M term in the reads of the shared structures", () => {
  for (const row of ROWS) {
    it(row.entry, async () => {
      const measured = await counts(row);
      const calls = row.calls[1] - row.calls[0];
      // A per-call walk of the structure is allowed only when it is charged to the work budget (the budget then stops it, at the same place on every machine); one that is not charged,
      // and one that is charged less than it reads, shows as reads that grow with S x M and steps that do not.
      const reads = crossTerm(measured);
      const steps = Math.max(0, crossTerm(measured, (count) => count.steps));
      expect(reads, `reads of the structure that grow with S x M (${[...measured.large[1].byMethod].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([name, count]) => `${name} ${String(count)}`).join(", ")})`).toBeLessThanOrEqual(READS_PER_STEP * steps + FREE_CROSS_READS_PER_CALL * calls);
      // The large shape is within the budget: the walk was not cut short, so the answers it gives are complete.
      expect(measured.large[1].spent).toBe(false);
    }, 120_000);
  }
});
