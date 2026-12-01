import {
  assertValidDiscoveryOutput,
  compareFindings,
  evaluateContractPair,
  firstWins,
  isEndpointCandidate,
  lineSpan,
  maxClassification,
  sortedMapKeys,
  stableKey,
  type ContractChangeKind,
  type ContractCompatibilityClassification,
  type ContractCompatibilityFinding,
  type ContractCompatibilityReport,
  type ContractPairEvaluation,
} from "./compatibility-pair.js";
import { compareContractCandidates, compareStrings, sortUnique } from "./order.js";
import type {
  ContractCandidate,
  ContractEvidenceSpan,
  DiscoveryOutput,
} from "./types.js";

/**
 * Sözleşme uyumluluk çekirdeği — TŞ v2.1 §11 (Architecture Contracts ve
 * Contract Drift, s.11–12) ve sprint-5 D2 (`causoryn_check_contracts`
 * aracının saf çekirdeği; MCP yüzeyi D3 orkestrasyonundadır).
 *
 * ŞİDDET SIRASI (toplam sınıflama için): breaking_candidate > risk >
 * unknown > backward-safe. unknown, görülemeyeni ifade eder; görülen yapısal
 * breaking delilini gizlemez (iki bulgu ayrı ayrı taşınır).
 *
 * SAF ÇEKİRDEK: fs/thread/saat/rastgele okumaz; girdileri mutasyona
 * uğratmaz; tüm sıralamalar kod noktası (codepoint) sırasındadır
 * (localeCompare ASLA yok — TŞ §8 invariant vi: aynı giriş → aynı çıktı).
 */

export { evaluateContractPair };
export type {
  ContractChangeKind,
  ContractCompatibilityClassification,
  ContractCompatibilityFinding,
  ContractCompatibilityReport,
  ContractPairEvaluation,
};

/** sql-discovery.ts'in belgeli diagnostic kodlarından kural eşlemesi. */
const SQL_DIAGNOSTIC_RULES: ReadonlyMap<
  string,
  { readonly ruleId: string; readonly classification: ContractCompatibilityClassification }
> = new Map([
  ["contracts/sql-drop-column", { ruleId: "column-dropped", classification: "breaking_candidate" }],
  ["contracts/sql-rename-column", { ruleId: "column-renamed", classification: "unknown" }],
  ["contracts/sql-rename-table", { ruleId: "table-renamed", classification: "unknown" }],
]);

/** sql-discovery.ts mesaj biçimi: "ALTER TABLE <table> <action> ...". */
const SQL_TABLE_NAME_PATTERN = /^ALTER\s+TABLE\s+([A-Za-z_][\w$]*)/iu;
/** "DROP COLUMN <name>" / "RENAME COLUMN <from> TO <to>" kolon adı yakalama. */
const SQL_DROP_COLUMN_PATTERN = /DROP\s+(?:COLUMN\s+)?([A-Za-z_][\w$]*)/iu;
const SQL_RENAME_COLUMN_PATTERN = /RENAME\s+(?:COLUMN\s+)?([A-Za-z_][\w$]*)\s+TO\s+([A-Za-z_][\w$]*)/iu;

function evaluateEndpointRemoval(
  candidate: ContractCandidate,
  ruleId: "removed-endpoint" | "method-changed",
  targetSpan: ContractEvidenceSpan | undefined,
): ContractPairEvaluation {
  return {
    matchKey: stableKey(candidate),
    sourceKind: candidate.sourceKind,
    nodeKind: candidate.nodeKind,
    name: candidate.name,
    changeKind: "removed",
    baseContractId: candidate.contractId,
    classification: "breaking_candidate",
    findings: [
      {
        ruleId,
        classification: "breaking_candidate",
        summary:
          ruleId === "removed-endpoint"
            ? `endpoint removed: ${candidate.method} ${candidate.route} (rule: removing an endpoint → breaking_candidate)`
            : `method changed on route: ${candidate.method} ${candidate.route} is missing in the target; the route remains in the target with other methods (rule: a method change → breaking_candidate)`,
        evidence: targetSpan === undefined ? [candidate.evidence] : [candidate.evidence, targetSpan],
      },
    ],
  };
}

function addedEndpointEvaluation(candidate: ContractCandidate): ContractPairEvaluation {
  return {
    matchKey: stableKey(candidate),
    sourceKind: candidate.sourceKind,
    nodeKind: candidate.nodeKind,
    name: candidate.name,
    changeKind: "added",
    targetContractId: candidate.contractId,
    classification: "backward-safe",
    findings: [
      {
        ruleId: "added-endpoint",
        classification: "backward-safe",
        summary: `new endpoint in target: ${candidate.method} ${candidate.route} (addition; does not affect existing clients)`,
        evidence: [candidate.evidence],
      },
    ],
  };
}

/**
 * İki keşif çıktısını (base → target) çiftlere ayırıp değerlendirir:
 * endpoint'ler route+metot düzeyinde (metot değişimi/ekleme/silme ayrımı
 * için), diğer adaylar kararlı anahtarla eşleşir. Hedef diagnostics'ındaki
 * SQL kolon değişim olayları ilgili tablo çiftine bağlanır; bağlanamayan
 * bulgu unattachedFindings'te ayrı raporlanır.
 */
export function checkContractCompatibility(
  baseInput: DiscoveryOutput,
  targetInput: DiscoveryOutput,
): ContractCompatibilityReport {
  const base = assertValidDiscoveryOutput(baseInput, "base");
  const target = assertValidDiscoveryOutput(targetInput, "target");

  // Determinizm: girdi sırasından bağımsız işlem (kanonik aday sırası).
  const baseSorted = [...base.contracts].sort(compareContractCandidates);
  const targetSorted = [...target.contracts].sort(compareContractCandidates);

  const evaluations: ContractPairEvaluation[] = [];

  /* --- endpoint bucket: route → metot → aday ----------------------- */
  const baseRoutes = new Map<string, Map<string, ContractCandidate>>();
  const targetRoutes = new Map<string, Map<string, ContractCandidate>>();
  for (const [routes, candidate] of [
    [baseRoutes, baseSorted],
    [targetRoutes, targetSorted],
  ] as const) {
    for (const entry of candidate) {
      if (!isEndpointCandidate(entry)) continue;
      const route = entry.route as string;
      const method = entry.method as string;
      let byMethod = routes.get(route);
      if (byMethod === undefined) {
        byMethod = new Map<string, ContractCandidate>();
        routes.set(route, byMethod);
      }
      if (!byMethod.has(method)) byMethod.set(method, entry); // ilk-kazanır (kanonik sıra)
    }
  }

  for (const route of sortedMapKeys(baseRoutes)) {
    const baseByMethod = baseRoutes.get(route);
    if (baseByMethod === undefined) continue;
    const targetByMethod = targetRoutes.get(route);

    if (targetByMethod === undefined) {
      // Route'ın TÜM metotları silinmiş: endpoint silme.
      for (const method of sortedMapKeys(baseByMethod)) {
        const candidate = baseByMethod.get(method);
        if (candidate !== undefined) {
          evaluations.push(evaluateEndpointRemoval(candidate, "removed-endpoint", undefined));
        }
      }
      continue;
    }

    for (const method of sortedMapKeys(baseByMethod)) {
      const baseCandidate = baseByMethod.get(method);
      if (baseCandidate === undefined) continue;
      const targetCandidate = targetByMethod.get(method);
      if (targetCandidate !== undefined) {
        evaluations.push(evaluateContractPair(baseCandidate, targetCandidate));
      } else {
        // Metot değişimi: route yaşıyor ama bu metot yok.
        const surviving = sortedMapKeys(targetByMethod)
          .map((entry) => targetByMethod.get(entry))
          .filter((entry): entry is ContractCandidate => entry !== undefined);
        evaluations.push(
          evaluateEndpointRemoval(baseCandidate, "method-changed", surviving[0]?.evidence),
        );
      }
    }

    // Mevcut route'a EKLENEN metotlar: added-endpoint (backward-safe ekleme).
    for (const method of sortedMapKeys(targetByMethod)) {
      if (baseByMethod.has(method)) continue;
      const candidate = targetByMethod.get(method);
      if (candidate !== undefined) {
        evaluations.push(addedEndpointEvaluation(candidate));
      }
    }
  }

  for (const route of sortedMapKeys(targetRoutes)) {
    if (baseRoutes.has(route)) continue;
    const targetByMethod = targetRoutes.get(route);
    if (targetByMethod === undefined) continue;
    for (const method of sortedMapKeys(targetByMethod)) {
      const candidate = targetByMethod.get(method);
      if (candidate !== undefined) {
        evaluations.push(addedEndpointEvaluation(candidate));
      }
    }
  }

  /* --- endpoint olmayan bucket: kararlı anahtar --------------------- */
  const baseOther = firstWins(
    baseSorted.filter((candidate) => !isEndpointCandidate(candidate)),
    stableKey,
  );
  const targetOther = firstWins(
    targetSorted.filter((candidate) => !isEndpointCandidate(candidate)),
    stableKey,
  );

  for (const key of sortUnique([...baseOther.keys(), ...targetOther.keys()], compareStrings)) {
    const baseCandidate = baseOther.get(key);
    const targetCandidate = targetOther.get(key);
    if (baseCandidate !== undefined && targetCandidate !== undefined) {
      evaluations.push(evaluateContractPair(baseCandidate, targetCandidate));
      continue;
    }
    if (baseCandidate !== undefined) {
      evaluations.push({
        matchKey: key,
        sourceKind: baseCandidate.sourceKind,
        nodeKind: baseCandidate.nodeKind,
        name: baseCandidate.name,
        changeKind: "removed",
        baseContractId: baseCandidate.contractId,
        classification: "breaking_candidate",
        findings: [
          {
            ruleId: "removed-contract",
            classification: "breaking_candidate",
            summary:
              `the entire contract is missing in target: ${key} — the contract-level form of the ` +
              "required-property-removal rule",
            evidence: [baseCandidate.evidence],
          },
        ],
      });
      continue;
    }
    if (targetCandidate !== undefined) {
      evaluations.push({
        matchKey: key,
        sourceKind: targetCandidate.sourceKind,
        nodeKind: targetCandidate.nodeKind,
        name: targetCandidate.name,
        changeKind: "added",
        targetContractId: targetCandidate.contractId,
        classification: "backward-safe",
        findings: [
          {
            ruleId: "added-contract",
            classification: "backward-safe",
            summary: `new contract in target: ${key} (addition; changeKind added)`,
            evidence: [targetCandidate.evidence],
          },
        ],
      });
    }
  }

  /* --- hedef diagnostics'ındaki SQL kolon/tablo olayları ------------ */
  const unattachedFindings: ContractCompatibilityFinding[] = [];
  const byMatchKey = new Map<string, ContractPairEvaluation>();
  for (const evaluation of evaluations) byMatchKey.set(evaluation.matchKey, evaluation);

  for (const diagnostic of target.diagnostics) {
    const rule = SQL_DIAGNOSTIC_RULES.get(diagnostic.code);
    if (rule === undefined) continue;
    const propertyMatch =
      rule.ruleId === "column-dropped"
        ? SQL_DROP_COLUMN_PATTERN.exec(diagnostic.message)
        : SQL_RENAME_COLUMN_PATTERN.exec(diagnostic.message);
    const property = propertyMatch?.[1];
    const tableMatch = SQL_TABLE_NAME_PATTERN.exec(diagnostic.message);
    const finding: ContractCompatibilityFinding = {
      ruleId: rule.ruleId,
      classification: rule.classification,
      summary:
        rule.ruleId === "column-dropped"
          ? `${diagnostic.message} — dropping a DB column is a candidate impact for consumers`
          : `${diagnostic.message} — renames are not classified; unknown (no fabricated verdict)`,
      ...(property === undefined ? {} : { property }),
      evidence: [lineSpan(diagnostic)],
    };

    const table = tableMatch?.[1];
    const matchKey = table === undefined ? undefined : `sql SchemaContract table:${table}`;
    const host = matchKey === undefined ? undefined : byMatchKey.get(matchKey);
    if (host === undefined) {
      unattachedFindings.push(finding);
      continue;
    }
    // Çifte bulgu barındıran değerlendirmeyi yeniden kur (readonly kayıtlar).
    const merged: ContractPairEvaluation = {
      ...host,
      findings: [...host.findings, finding].sort(compareFindings),
      classification: maxClassification([...host.findings, finding]),
      changeKind: "modified",
    };
    byMatchKey.set(matchKey as string, merged);
  }

  const finalEvaluations = [...byMatchKey.values()].sort((a, b) =>
    compareStrings(a.matchKey, b.matchKey),
  );

  const reportClassification = maxClassification([
    ...finalEvaluations.flatMap((evaluation) => evaluation.findings),
    ...unattachedFindings,
  ]);

  return {
    classification: reportClassification,
    evaluations: finalEvaluations,
    unattachedFindings: [...unattachedFindings].sort(compareFindings),
  };
}
