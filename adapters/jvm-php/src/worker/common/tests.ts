/**
 * Tests: which declared tests are accepted (a test that needs a base type counts only when its
 * supertypes reach it) and the TESTS edges derived from the calls a test makes to non-test code.
 * A TESTS edge is never stronger than the call it comes from or the evidence for the test itself.
 */
import type { ResponseBuilder } from "../facts.js";
import type { OutlineFile, TestDecl } from "../types.js";
import { edgeFact } from "./edge-fact.js";
import type { Hierarchy } from "./hierarchy.js";
import { testWithHead } from "./qualified-heads.js";
import type { ResolvedCall } from "./resolve-calls.js";
import { entryKey, type SymbolIndex } from "./symbols.js";

/** A test together with the file that declares it. */
export interface AcceptedTest {
  readonly file: OutlineFile;
  readonly test: TestDecl;
}

function stripLeading(name: string, separator: string): string {
  return name.startsWith(separator) ? name.slice(1) : name;
}

/** How many tests are looked at between two questions to `shouldStop`. */
const STOP_CHECK_INTERVAL = 256;

/**
 * The declared tests whose base requirement (if any) holds. `shouldStop` is asked for every file and
 * every few hundred tests; once it says so the tests accepted so far are returned.
 */
export function acceptTests(index: SymbolIndex, hierarchy: Hierarchy, shouldStop: () => boolean = () => false): AcceptedTest[] {
  const accepted: AcceptedTest[] = [];
  let looked = 0;
  for (const file of index.files) {
    if (shouldStop()) return accepted;
    for (const test of file.tests) {
      looked += 1;
      if (looked % STOP_CHECK_INTERVAL === 0 && shouldStop()) return accepted;
      const required = test.requiresBase;
      if (required !== undefined) {
        const owner = index.entryOf(file.path, required.owner);
        if (owner === undefined) continue;
        const wanted = new Set(required.baseNames.map((name) => stripLeading(name, index.settings.separator)));
        const reached = hierarchy
          .externalAncestors(owner)
          .some((name) => wanted.has(stripLeading(name, index.settings.separator)));
        if (!reached) continue;
      }
      // A test that an unreadable file declares may have been recognized from a misread annotation: it is never stronger than `heuristic`.
      const head = testWithHead(index, file, test);
      accepted.push({ file, test: file.unreadable === true && head.classification === "verified" ? { ...head, classification: "heuristic" } : head });
    }
  }
  return accepted;
}

/** Emits a TESTS edge for each resolved call a test makes to a declaration that is not a test. */
export class TestsEdgeEmitter {
  private readonly classification = new Map<string, "verified" | "heuristic">();

  constructor(
    private readonly index: SymbolIndex,
    private readonly builder: ResponseBuilder,
    accepted: readonly AcceptedTest[],
  ) {
    for (const { file, test } of accepted) {
      const key = `${file.path}\u0000${test.qualifiedName}`;
      // A name declared twice stays verified only when every declaration is.
      this.classification.set(key, this.classification.get(key) === "heuristic" ? "heuristic" : test.classification);
    }
  }

  /** Handles one resolved call (a call of a non-test caller or to a test is ignored). */
  visit(call: ResolvedCall): void {
    const level = this.classification.get(entryKey(call.caller));
    const target = call.targets[0];
    if (level === undefined || target === undefined || this.index.isTest(target)) return;
    const resolution = level === "verified" && call.fact.resolution === "verified" ? "verified" : "heuristic";
    const reason =
      call.fact.ambiguity?.reason ??
      (level === "heuristic"
        ? "the test is recognized only by a naming convention"
        : "the call is not proven to reach the target");
    this.builder.addEdge(
      edgeFact(
        "TESTS",
        this.index.refOf(call.caller),
        this.index.refOf(target),
        resolution,
        { file: call.caller.file, startLine: call.fact.startLine, endLine: call.fact.endLine },
        "the test calls the target",
        resolution === "heuristic"
          ? { ambiguity: { candidates: call.fact.ambiguity?.candidates ?? [target.symbol.qualifiedName], reason } }
          : {},
      ),
    );
  }
}
