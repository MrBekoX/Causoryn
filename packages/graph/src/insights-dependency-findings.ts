import { isDocumentedPythonDistribution } from "./insights-dependency-names.js";
import type {
  DependencyFinding,
  DependencyFindingKind,
  Group,
  ImportInfo,
} from "./insights-dependency-types.js";
import {
  BoundedSorted,
  capConfidence,
  cmp,
  confidenceFromResolution,
  type InsightConfidence,
} from "./insights-graph-shared.js";
import type { DeclaredDependency, ParsedManifest } from "./insights-manifest-parse.js";

/** Finding builders and the bounded, order-independent finding collector of the dependency insight. */

export const MAX_IMPORTERS = 5;
export const MAX_FINDING_EVIDENCE_IDS = 8;

const KIND_ORDER: Readonly<Record<DependencyFindingKind, number>> = {
  "undeclared-import": 0,
  "unused-declared": 1,
  unknown: 2,
};

/** Total order over findings: equal findings are equal in every field, so trimming is deterministic. */
export function compareFindings(a: DependencyFinding, b: DependencyFinding): number {
  return (
    cmp(a.ecosystem, b.ecosystem) ||
    cmp(a.manifestPath, b.manifestPath) ||
    KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
    cmp(a.name, b.name) ||
    cmp(a.section ?? "", b.section ?? "") ||
    cmp(a.reasons.join("\n"), b.reasons.join("\n"))
  );
}

/**
 * Keeps the `max` smallest findings (by compareFindings) while counting every finding by kind.
 * The buffer is trimmed whenever it doubles, so a hostile number of declarations never
 * materialises more than about 2 x max findings at once.
 */
export class FindingSink {
  private readonly kept: BoundedSorted<DependencyFinding>;
  readonly counts: Record<DependencyFindingKind, number> = {
    "unused-declared": 0,
    "undeclared-import": 0,
    unknown: 0,
  };

  constructor(max: number) {
    this.kept = new BoundedSorted(max, compareFindings);
  }

  add(finding: DependencyFinding): void {
    this.counts[finding.kind] += 1;
    this.kept.add(finding);
  }

  total(): number {
    return this.kept.total;
  }

  result(): DependencyFinding[] {
    return this.kept.result();
  }
}

export function unusedFinding(
  group: Group,
  manifest: ParsedManifest,
  dep: DeclaredDependency,
  isTypes: boolean,
): DependencyFinding {
  const reasons = [
    `no import of '${dep.name}' was found in the ${String(group.files.size)} source file(s) governed by ${manifest.relativePath}`,
  ];
  let kind: DependencyFindingKind = "unused-declared";
  let confidence: InsightConfidence = "medium";
  if (dep.section === "peerDependencies") {
    kind = "unknown";
    confidence = "low";
    reasons.push("peer dependency: consumers of the package provide it, so the package itself may never import it");
  } else if (isTypes) {
    kind = "unknown";
    confidence = "low";
    reasons.push("type packages can be consumed implicitly through tsconfig `types` or global augmentation");
  } else if (group.ecosystem === "pypi" && !isDocumentedPythonDistribution(dep.name)) {
    kind = "unknown";
    confidence = "low";
    reasons.push(
      "the import name may differ from the distribution name and no documented mapping exists, so a missing import of the distribution name does not prove it unused",
    );
  } else if (dep.section !== "dependencies") {
    confidence = "low";
    reasons.push("development, build and optional packages are often used through CLIs or config files that never appear as imports");
  } else if (group.ecosystem === "nuget") {
    confidence = "low";
    reasons.push("NuGet packages can be analyzers, build tools or transitive-only references without any using directive");
  } else {
    reasons.push("a manifest cannot rule out use through scripts, config files or dynamic loading");
  }
  return {
    kind,
    ecosystem: group.ecosystem,
    manifestPath: manifest.relativePath,
    name: dep.name,
    section: dep.section,
    confidence,
    reasons,
    importers: [],
    evidenceIds: [],
  };
}

/** `ancestors` are the enclosing groups of the same ecosystem, nearest first. */
export function undeclaredFinding(group: Group, info: ImportInfo, ancestors: readonly Group[]): DependencyFinding {
  const manifestPath = (group.manifests[0] as ParsedManifest).relativePath;
  const importers = [...info.importers].sort(cmp);
  const reasons = [
    `imported by ${String(importers.length)} file(s) (best resolution: ${info.resolution}) but not declared in ${group.manifests.map((m) => m.relativePath).join(", ")}`,
  ];
  let kind: DependencyFindingKind = "undeclared-import";
  let confidence = confidenceFromResolution(info.resolution);
  const ancestor = ancestors.find((other) => info.keys.some((key) => other.declaredKeys.has(key)));
  if (ancestor !== undefined) {
    confidence = capConfidence(confidence, "medium");
    reasons.push(`declared only in the ancestor manifest ${(ancestor.manifests[0] as ParsedManifest).relativePath} (hoisted); the importing package does not declare its own dependency`);
  } else if (!info.mapped) {
    kind = "unknown";
    confidence = "low";
    reasons.push(
      group.ecosystem === "pypi"
        ? "the import name matches no declared distribution and has no documented mapping; it may come from a transitive dependency or a differently named distribution"
        : "the namespace matches no declared package id; it may come from the shared framework or a transitive package",
    );
  } else if (group.ecosystem !== "npm") {
    confidence = capConfidence(confidence, "medium");
  }
  if (kind === "undeclared-import" && info.resolution === "unresolved") {
    reasons.push("the import was not resolved; it may be a path alias or a missing install");
  }
  return {
    kind,
    ecosystem: group.ecosystem,
    manifestPath,
    name: info.name,
    confidence,
    reasons,
    importers: importers.slice(0, MAX_IMPORTERS),
    evidenceIds: info.evidence.slice(0, MAX_FINDING_EVIDENCE_IDS),
  };
}
