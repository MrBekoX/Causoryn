import { isNameResolvableNode, type GraphNode, type SnapshotGraph } from "@causoryn/domain";
import {
  analyzeImpact,
  resolveImpactLimits,
  type ImpactAffectedNode,
  type ImpactResult,
} from "@causoryn/graph";

import { pathsHoldingContracts, scanContracts } from "./contract-links.js";
import { PreflightError } from "./errors.js";
import { cmp, filePathOf } from "./graph-order.js";
import { assembleContractChecks } from "./manifest-contracts.js";
import { computePreflightManifestId } from "./manifest-serialization.js";
import {
  PREFLIGHT_MANIFEST_DEFAULTS,
  PREFLIGHT_MANIFEST_LIMITS,
  type FileAuthorizationDecision,
  type FileAuthorizer,
  type PreflightContractCheck,
  type PreflightContractCheckInput,
  type PreflightContractClassification,
  type PreflightContractCounterpart,
  type PreflightContractRelation,
  type PreflightContractStatus,
  type PreflightDisambiguationCandidate,
  type PreflightDisambiguationEntry,
  type PreflightIdentifiedTarget,
  type PreflightImpactCandidate,
  type PreflightImpactLimits,
  type PreflightManifest,
  type PreflightManifestInput,
  type PreflightSourceRevision,
} from "./manifest-types.js";
import { requireNonBlankString } from "./manifest-validation.js";

/**
 * causoryn_preflight_change manifest çekirdeği — sprint-5 D4.
 *
 * SAF ÇEKİRDEK: fs/thread/saat/rastgele okumaz; MCP türlerini import etmez;
 * girdileri mutasyona uğratmaz. Tüm çıktı dizileri kanonik sıralı → aynı
 * girdi iki koşumda bit-bit aynı JSON'u üretir; girdi dizi sırası çıktıyı
 * değiştirmez (TŞ §8 invariant vi). preflightId, manifest gövdesinin
 * canonical JSON SHA-256 karmasıdır (domain ids.ts örüntüsü).
 */

export { PREFLIGHT_MANIFEST_DEFAULTS, PREFLIGHT_MANIFEST_LIMITS };
export type {
  FileAuthorizationDecision,
  FileAuthorizer,
  PreflightContractCheck,
  PreflightContractCheckInput,
  PreflightContractClassification,
  PreflightContractCounterpart,
  PreflightContractRelation,
  PreflightContractStatus,
  PreflightDisambiguationCandidate,
  PreflightDisambiguationEntry,
  PreflightIdentifiedTarget,
  PreflightImpactCandidate,
  PreflightImpactLimits,
  PreflightManifest,
  PreflightManifestInput,
  PreflightSourceRevision,
};

/** The part of the impact analysis the manifest reads. */
type ImpactView = Pick<
  ImpactResult,
  "targets" | "unresolvedTargets" | "affectedNodes" | "rationales"
>;

/**
 * The impact view of a spec-only target: there is no code node to walk from, so no analysis runs.
 * The input limits are still resolved by the rule `analyzeImpact` uses (one definition), so the
 * same request is accepted, rejected or clamped whether or not its target is a spec. What the
 * rationale says depends on what the manifest holds: the defined contracts are listed only when
 * contract checks were requested.
 */
function specOnlyImpact(input: PreflightManifestInput): ImpactView {
  const rationales: string[] = [];
  resolveImpactLimits(input.impactLimits ?? {}, rationales);
  rationales.push(
    input.includeContracts === false
      ? "the target files are contract specs without a code node: no impact analysis ran; contract check was not requested, so the contracts they define are not listed"
      : "the target files are contract specs without a code node: no impact analysis ran; the contracts they define are listed in contractChecks (relation defines)",
  );
  return { targets: [], unresolvedTargets: [], affectedNodes: [], rationales };
}

function requireLimit(
  name: string,
  requested: number | undefined,
  ceiling: number,
  limitations: string[],
): number {
  if (requested === undefined) return ceiling;
  if (typeof requested !== "number" || !Number.isInteger(requested) || requested < 1) {
    throw new PreflightError(
      "preflight/invalid-input",
      `${name} must be a positive integer: ${String(requested)}`,
    );
  }
  if (requested > ceiling) {
    limitations.push(
      `${name}=${String(requested)} exceeds the ceiling and was capped at ${String(ceiling)} (resource budget)`,
    );
    return ceiling;
  }
  return requested;
}

/**
 * Belirsiz hedef için deterministik aday araması: önce tam qualifiedName
 * eşleşmeleri (exact-name), hiç yoksa ".<hedef>" ile biten qualifiedName'ler
 * (suffix-segment). Sonuçlar ADAYDIR — çözümleme yapılmaz; liste tavana
 * kadar kırpılır ve kırpım limitation olarak raporlanır.
 */
function disambiguationCandidates(
  snapshot: SnapshotGraph,
  target: string,
  cap: number,
  limitations: string[],
): PreflightDisambiguationCandidate[] {
  const exact: PreflightDisambiguationCandidate[] = [];
  const suffix: PreflightDisambiguationCandidate[] = [];
  const suffixToken = `.${target}`;
  for (const node of snapshot.nodes) {
    if (!isNameResolvableNode(node)) continue; // the derived layer is not a symbol candidate
    const candidate: PreflightDisambiguationCandidate = {
      nodeId: node.id,
      kind: node.kind,
      qualifiedName: node.qualifiedName,
      matchBasis: node.qualifiedName === target ? "exact-name" : "suffix-segment",
    };
    if (node.qualifiedName === target) exact.push(candidate);
    else if (node.qualifiedName.endsWith(suffixToken)) suffix.push(candidate);
  }
  const byName = (a: PreflightDisambiguationCandidate, b: PreflightDisambiguationCandidate): number => {
    const nameGap = cmp(a.qualifiedName, b.qualifiedName);
    return nameGap !== 0 ? nameGap : cmp(a.nodeId, b.nodeId);
  };
  exact.sort(byName);
  suffix.sort(byName);
  const chosen = exact.length > 0 ? exact : suffix;
  if (chosen.length > cap) {
    limitations.push(
      `candidate list truncated: "${target}" matched ${String(chosen.length)} nodes; the cap is ${String(cap)}`,
    );
    return chosen.slice(0, cap);
  }
  return chosen;
}

function toImpactCandidate(affected: ImpactAffectedNode): PreflightImpactCandidate {
  return {
    id: affected.nodeId,
    kind: affected.kind,
    qualifiedName: affected.qualifiedName,
    certainty: affected.certainty,
    resolution: affected.resolution,
    minDepth: affected.minDepth,
    pathCount: affected.pathCount,
    pathEvidenceIds: affected.pathEvidenceIds,
    targetNodeIds: affected.targetNodeIds,
  };
}

/**
 * Preflight manifestini üretir: intent + hedef kümesi → analyzeImpact
 * (packages/graph) + sözleşme denetimi eşlemesi + test planı referansı +
 * sourceRevision → kanonik, deterministik ADAY manifest. Kod yazmaz; yalnızca
 * aday üretir (candidateOnly=true).
 */
export function buildPreflightManifest(
  snapshot: SnapshotGraph,
  input: PreflightManifestInput,
): PreflightManifest {
  // 1) Snapshot durumu: yalnızca ready/partial (impact.ts ile aynı kural;
  //    hata kodu paket sınırında preflight/... önekli olur).
  const state = snapshot.meta?.state;
  if (state !== "ready" && state !== "partial") {
    throw new PreflightError(
      "preflight/snapshot-state",
      `a preflight manifest can only be built on a ready or partial snapshot; snapshot state: ${String(state)}`,
    );
  }

  // 2) Intent: boş/blank reddedilir; intentLabel kanonik beyaz-boşluk
  //    normalizasyonudur (anlamsal işleme/LLM yok — uydurma etiket yok).
  const intent = requireNonBlankString("intent", input.intent);
  const intentLabel = intent.trim().replace(/\s+/g, " ");

  // 3) Hedef kümesi: en az bir üye; tekilleştirme kanonik sırada (girdi
  //    sırası çıktıyı değiştirmemeli).
  const rawSymbols = input.targetSymbols ?? [];
  const rawFiles = input.targetFiles ?? [];
  if (rawSymbols.length === 0 && rawFiles.length === 0) {
    throw new PreflightError(
      "preflight/invalid-input",
      "targetSymbols and targetFiles cannot both be empty: provide at least one symbol or file target",
    );
  }
  for (const target of rawSymbols) {
    requireNonBlankString("targetSymbols entry", target);
  }
  for (const file of rawFiles) {
    requireNonBlankString("targetFiles entry", file);
  }
  const uniqueSymbols = [...new Set(rawSymbols)].sort(cmp);
  const uniqueFiles = [...new Set(rawFiles)].sort(cmp);

  // 4) Dosya yetkilendirmesi: fail-closed — targetFiles boş değilse
  //    authorizeFile zorunlu; red kararı yetki reddidir (sessiz düşürme yok).
  const limitations: string[] = [];
  const authorizedPaths: string[] = [];
  if (uniqueFiles.length > 0) {
    if (input.authorizeFile === undefined) {
      throw new PreflightError(
        "preflight/invalid-input",
        "targetFiles was given but authorizeFile was not provided: target files cannot be used without an authorization decision (fail-closed)",
      );
    }
    for (const file of uniqueFiles) {
      const decision = input.authorizeFile(file);
      if (!decision.allowed) {
        throw new PreflightError(
          "preflight/file-not-authorized",
          `target file not authorized: ${file}` +
            ` (${decision.code ?? "workspace/path-denied"})` +
            `${decision.reason === undefined ? "" : ` — ${decision.reason}`}`,
        );
      }
      authorizedPaths.push(decision.relativePath ?? file);
    }
    authorizedPaths.sort(cmp);
  }

  // 5) Sınır: belirsizlik aday tavanı (istek aşarsa kırpılır + limitation).
  const maxDisambiguationCandidates = requireLimit(
    "maxDisambiguationCandidates",
    input.maxDisambiguationCandidates,
    PREFLIGHT_MANIFEST_LIMITS.maxDisambiguationCandidates,
    limitations,
  );

  // 6) Dosya hedefleri → File node eşleşmesi (yetkilendirilmiş kanonik yol
  //    ile; birden fazla eşleşmede savunmada id sırasının ilki).
  const fileNodeByPath = new Map<string, GraphNode>();
  for (const node of snapshot.nodes) {
    if (node.kind !== "File") continue;
    const path = filePathOf(node);
    const existing = fileNodeByPath.get(path);
    if (existing === undefined || cmp(existing.id, node.id) > 0) {
      fileNodeByPath.set(path, node);
    }
  }
  const matchedFileNodes: GraphNode[] = [];
  const pathsWithoutFileNode: string[] = [];
  for (const authorized of authorizedPaths) {
    const node = fileNodeByPath.get(authorized);
    if (node === undefined) pathsWithoutFileNode.push(authorized);
    else matchedFileNodes.push(node);
  }
  matchedFileNodes.sort((a, b) => cmp(a.id, b.id));

  // 7) Etki analizi: packages/graph analyzeImpact YENİDEN KULLANILIR. İstisna: tek hedef,
  //    kontrat içeren bir spec dosyasıdır (File node'u yok) → analiz edilecek kod düğümü yoktur;
  //    spec'in tanımladığı kontratlar contractChecks'te `defines` olarak listelenir.
  //    Karar includeContracts'tan bağımsızdır: aynı girdi bayrağa göre hata/başarı vermez.
  const contractScan = scanContracts(snapshot);
  const specPaths = pathsHoldingContracts(contractScan, authorizedPaths);
  const impactTargets = [...uniqueSymbols, ...matchedFileNodes.map((node) => node.id)];
  const specOnlyTarget = impactTargets.length === 0 && specPaths.size > 0;
  const impact: ImpactView = specOnlyTarget
    ? specOnlyImpact(input)
    : analyzeImpact(snapshot, {
        targets: impactTargets,
        ...(input.impactLimits?.maxDepth === undefined
          ? {}
          : { maxDepth: input.impactLimits.maxDepth }),
        ...(input.impactLimits?.maxPaths === undefined
          ? {}
          : { maxPaths: input.impactLimits.maxPaths }),
        ...(input.impactLimits?.maxNodes === undefined
          ? {}
          : { maxNodes: input.impactLimits.maxNodes }),
      });

  // 8) identifiedTargets: sembol kökleri (origin=symbol) + dosya kökleri (origin=file).
  const matchedFileIds = new Set(matchedFileNodes.map((node) => node.id));
  const identifiedTargets: PreflightIdentifiedTarget[] = [
    ...impact.targets.map((target) => ({
      nodeId: target.nodeId,
      kind: target.kind,
      qualifiedName: target.qualifiedName,
      origin: matchedFileIds.has(target.nodeId)
        ? ("file" as const)
        : ("symbol" as const),
    })),
    ...matchedFileNodes
      .filter((node) => !impact.targets.some((target) => target.nodeId === node.id))
      .map((node) => ({
        nodeId: node.id,
        kind: node.kind,
        qualifiedName: filePathOf(node),
        origin: "file" as const,
      })),
  ].sort((a, b) => {
    const nameGap = cmp(a.qualifiedName, b.qualifiedName);
    return nameGap !== 0 ? nameGap : cmp(a.nodeId, b.nodeId);
  });

  // 9) impactCandidates: analyzeImpact affectedNodes'un TŞ §10.3 alan adlarıyla kopyası.
  const impactCandidates = impact.affectedNodes.map(toImpactCandidate);

  // 10) Belirsiz hedefler: unresolvedTargets üzerine ADAY araması; otomatik kesinleştirme YOK.
  const candidateTargets: PreflightDisambiguationEntry[] = [];
  for (const unresolved of impact.unresolvedTargets) {
    const candidates = disambiguationCandidates(
      snapshot,
      unresolved.target,
      maxDisambiguationCandidates,
      limitations,
    );
    candidateTargets.push({
      target: unresolved.target,
      reason: unresolved.reason,
      candidates,
    });
    if (candidates.length === 0) {
      limitations.push(
        `no candidates found: "${unresolved.target}" could not be linked to a symbol; the candidate list is empty and nothing is resolved automatically`,
      );
    }
  }
  const requiresDisambiguation = candidateTargets.length > 0;

  // 11) contractChecks: çağıranın kayıtları → TŞ §10.3 status eşlemesi + hedeflerin
  //     kontrat bağlantıları (hükümsüz: classification/status hep "unknown").
  let contractChecks: PreflightContractCheck[] = [];
  if (input.includeContracts === false) {
    limitations.push(
      "contract check not requested (includeContracts=false); contractChecks left empty",
    );
  } else {
    contractChecks = assembleContractChecks(
      {
        snapshot,
        scan: contractScan,
        targets: identifiedTargets,
        authorizedPaths,
        callerChecks: input.contractChecks,
      },
      limitations,
    );
  }

  // A target file the snapshot has no File node for: honest limitation, unless the path is a spec
  // whose contracts ARE listed (the target then DEFINES them). With contract check off nothing
  // is listed for the path, so the note that names it stays.
  const specPathsListed = input.includeContracts === false ? new Set<string>() : specPaths;
  for (const missing of pathsWithoutFileNode) {
    if (specPathsListed.has(missing)) continue;
    limitations.push(
      `changed file is not in the snapshot: "${missing}" has no matching File node, so no candidates can be produced (nothing is guessed)`,
    );
  }

  // 12) testPlanId: D6 çıktısına referans — aynen taşınır.
  let testPlanId: string | undefined;
  if (typeof input.testPlanId !== "undefined") {
    const requestedPlanId = requireNonBlankString("testPlanId", input.testPlanId);
    if (input.includeTestPlan === false) {
      limitations.push(
        "testPlanId was given but includeTestPlan=false; the test plan reference was not added to the manifest",
      );
    } else {
      testPlanId = requestedPlanId;
    }
  } else if (input.includeTestPlan === true) {
    limitations.push(
      "testPlanId not provided: includeTestPlan=true, but no test plan reference (deriveTestPlan output) is attached to the manifest",
    );
  }

  // 13) sourceRevision: git-read kaydı doğrulanır ve aynen taşınır.
  let sourceRevision: PreflightSourceRevision | undefined;
  if (typeof input.sourceRevision !== "undefined") {
    const revision = input.sourceRevision;
    if (revision.kind !== "working-tree") {
      throw new PreflightError(
        "preflight/invalid-input",
        `sourceRevision.kind must be "working-tree": ${String(revision.kind)}`,
      );
    }
    const head = requireNonBlankString("sourceRevision.head", revision.head);
    if (!/^[0-9a-fA-F]{4,64}$/.test(head)) {
      throw new PreflightError(
        "preflight/invalid-input",
        `sourceRevision.head must be a git commit SHA (4-64 hex characters): ${head}`,
      );
    }
    if (typeof revision.dirty !== "undefined" && typeof revision.dirty !== "boolean") {
      throw new PreflightError(
        "preflight/invalid-input",
        `sourceRevision.dirty must be a boolean: ${String(revision.dirty)}`,
      );
    }
    sourceRevision = {
      kind: "working-tree",
      head: head.toLowerCase(),
      ...(revision.dirty === undefined ? {} : { dirty: revision.dirty }),
    };
  } else {
    limitations.push(
      "sourceRevision not provided: no read-only git HEAD resolution is attached to this manifest",
    );
  }

  // 14) limitations: host katkısı + çekirdek notları + impact rationale'leri.
  for (const note of input.limitations ?? []) {
    limitations.push(requireNonBlankString("limitations entry", note));
  }
  limitations.push(...impact.rationales);
  const uniqueLimitations = [...new Set(limitations)].sort(cmp);

  // 15) Manifest gövdesi + preflightId (canonical JSON SHA-256).
  const manifest: PreflightManifest = {
    preflightId: "",
    baseSnapshotId: snapshot.meta.id,
    intentLabel,
    candidateOnly: true,
    identifiedTargets,
    impactCandidates,
    contractChecks,
    testPlanId,
    requiresDisambiguation,
    candidateTargets,
    limitations: uniqueLimitations,
    sourceRevision,
  };
  return { ...manifest, preflightId: computePreflightManifestId(manifest) };
}
