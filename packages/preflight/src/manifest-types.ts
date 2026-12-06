import type { NodeKind } from "@causoryn/domain";

/** TŞ §20 resource budget örüntüsü: aday liste tavanı. */
export const PREFLIGHT_MANIFEST_LIMITS = {
  maxDisambiguationCandidates: 50,
  /** Derived contract link records kept per manifest; the cut is reported in limitations. */
  maxContractChecks: 50,
  /** Counterparts listed per contract link record; the rest is counted in `counterpartsOmitted`. */
  maxCounterparts: 10,
} as const;

/** İstek yapılmadığında uygulanan varsayılanlar. */
export const PREFLIGHT_MANIFEST_DEFAULTS = {
  maxDisambiguationCandidates: 10,
} as const;

/** Kaynak revizyon kaydı (TŞ §10.3 sourceRevision gövdesi). */
export interface PreflightSourceRevision {
  /** Yalnızca working-tree kind'ı bu çekirdekte anlamlıdır (TŞ örneği). */
  readonly kind: "working-tree";
  /** Git commit SHA'sı (4-64 hex; resolveSourceRevision üretir). */
  readonly head: string;
  /** Çalışma ağacı kirli mi (git status); belirlenemiyorsa yok. */
  readonly dirty?: boolean;
}

/** D2/D3 sınıflama sözlüğü (packages/contracts compatibility.ts ile aynı). */
export type PreflightContractClassification =
  | "backward-safe"
  | "risk"
  | "breaking_candidate"
  | "unknown";

/** TŞ §10.3 contractChecks.status sözlüğü (deterministik eşleme aşağıda). */
export type PreflightContractStatus = "at_risk" | "backward_safe" | "unknown";

/** D2/D3'ten gelen tek sözleşme denetim kaydı (çağrı katmanı eşler). */
export interface PreflightContractCheckInput {
  readonly contractId: string;
  readonly classification: PreflightContractClassification;
  readonly summary?: string;
}

/** How a target relates to a contract: it produces it, consumes it, or defines it (spec / contract node). */
export type PreflightContractRelation = "produces" | "consumes" | "defines";

/** The OTHER side of a contract link: a code node that produces or consumes the same contract. */
export interface PreflightContractCounterpart {
  readonly nodeId: string;
  readonly kind: NodeKind;
  readonly qualifiedName: string;
  /** Kök-göreceli konum yolu; konumsuz düğümde yok. */
  readonly relativePath?: string;
  /** What the counterpart does with the contract. */
  readonly relation: "produces" | "consumes";
  readonly resolution: "verified" | "heuristic";
}

/**
 * Manifest'teki sözleşme denetimi: TŞ status + kaynak sınıflama birlikte. The optional fields are
 * written only by the contract link derivation and enter the manifest hash only when
 * present, so a record a caller passes hashes exactly as before.
 */
export interface PreflightContractCheck {
  readonly contractId: string;
  readonly status: PreflightContractStatus;
  readonly classification: PreflightContractClassification;
  readonly summary?: string;
  readonly relation?: PreflightContractRelation;
  readonly contractName?: string;
  /** Resolution of the target's own link (produces/consumes); a `defines` record has none. */
  readonly resolution?: "verified" | "heuristic";
  /** The other side of the link, sorted, at most `PREFLIGHT_MANIFEST_LIMITS.maxCounterparts`. */
  readonly counterparts?: readonly PreflightContractCounterpart[];
  /** Counterparts that exist beyond the listed ones (only when positive). */
  readonly counterpartsOmitted?: number;
}

/**
 * Yetkilendirme kararı (WorkspaceAccessPolicy.checkFile kararının yapısal
 * kopyası). allowed=false ise code/reason yetki reddi mesajına taşınır.
 */
export interface FileAuthorizationDecision {
  readonly allowed: boolean;
  /** Reddin politika kodu (ör. workspace/path-denied). */
  readonly code?: string;
  /** Reddin insan-okur gerekçesi. */
  readonly reason?: string;
  /** İzinli durumda kanonik kök-göreceli yol (politika döner). */
  readonly relativePath?: string;
}

/** Deterministik dosya yetkilendirme işlevi (saf; girdi dosya adı). */
export type FileAuthorizer = (file: string) => FileAuthorizationDecision;

/** analyzeImpact passthrough sınırları (tavanlar impact.ts'tedir). */
export interface PreflightImpactLimits {
  readonly maxDepth?: number;
  readonly maxPaths?: number;
  readonly maxNodes?: number;
}

/** buildPreflightManifest girdisi (TŞ §10.2 + birleştirme referansları). */
export interface PreflightManifestInput {
  /** Değişiklik niyeti (metin; boş/blank reddedilir). */
  readonly intent: string;
  /** Sembol hedefleri: node kimliği veya TAM qualifiedName. */
  readonly targetSymbols?: readonly string[];
  /** Dosya hedefleri: kök-göreceli yol; authorizeFile kararı zorunludur. */
  readonly targetFiles?: readonly string[];
  /** Sözleşme denetimlerinin manifest'e katılması (varsayılan: katılır). */
  readonly includeContracts?: boolean;
  /** Test planı referansının manifest'e katılması (varsayılan: katılır). */
  readonly includeTestPlan?: boolean;
  /** D2/D3 sözleşme değerlendirme kayıtları. */
  readonly contractChecks?: readonly PreflightContractCheckInput[];
  /** D6 deriveTestPlan çıktısı referansı. */
  readonly testPlanId?: string;
  /** Host katmanı katkı notları (limitations'a birleşir). */
  readonly limitations?: readonly string[];
  /** git-read salt-okunur HEAD kaydı (resolveSourceRevision çıktısı). */
  readonly sourceRevision?: PreflightSourceRevision;
  /** analyzeImpact passthrough sınırları. */
  readonly impactLimits?: PreflightImpactLimits;
  /** Hedef başına belirsizlik aday listesi sınırı. */
  readonly maxDisambiguationCandidates?: number;
  /** Dosya yetkilendirme kararı; targetFiles boş değilse ZORUNLU. */
  readonly authorizeFile?: FileAuthorizer;
}

/** TŞ §10.3 impactCandidates örneğinin (id/pathEvidenceIds/certainty) zengin karşılığı. */
export interface PreflightImpactCandidate {
  readonly id: string;
  readonly kind: NodeKind;
  readonly qualifiedName: string;
  /** Yapısal sınıflama: direct | indirect | possible (TŞ §13; %100 iddiası yok). */
  readonly certainty: "direct" | "indirect" | "possible";
  /** Güven ekseninde ayrı alan: verified | heuristic | unresolved. */
  readonly resolution: "verified" | "heuristic" | "unresolved";
  readonly minDepth: number;
  readonly pathCount: number;
  /** Temsilî yolun kanıtları (TŞ §10.3 pathEvidenceIds). */
  readonly pathEvidenceIds: readonly string[];
  readonly targetNodeIds: readonly string[];
}

/** Çözümlenmiş hedef; origin sembol mü dosya mı olduğunu ayırt eder. */
export interface PreflightIdentifiedTarget {
  readonly nodeId: string;
  readonly kind: NodeKind;
  readonly qualifiedName: string;
  readonly origin: "symbol" | "file";
}

/** Belirsizlik adayı: ADAYLIK — çözümleme değildir (TŞ §10.3). */
export interface PreflightDisambiguationCandidate {
  readonly nodeId: string;
  readonly kind: NodeKind;
  readonly qualifiedName: string;
  /** exact-name: tam qualifiedName eşleşmesi; suffix-segment: ".<hedef>" sonu. */
  readonly matchBasis: "exact-name" | "suffix-segment";
}

/** Bir hedefin belirsizlik kaydı + aday listesi. */
export interface PreflightDisambiguationEntry {
  readonly target: string;
  readonly reason: string;
  readonly candidates: readonly PreflightDisambiguationCandidate[];
}

/**
 * Preflight Manifest — yalnızca ADAY (candidateOnly sabit true). Bu değer
 * üretilirken hiçbir dosya yazılmaz, hiçbir komut çalıştırılmaz (TŞ §10.3;
 * ADR-007 preflight/verify ayrımı, ADR-008 salt-okunur workspace).
 */
export interface PreflightManifest {
  /** Gövde karması: preflight:<sha256-hex-64> (canonical JSON, deterministik). */
  readonly preflightId: string;
  readonly baseSnapshotId: string;
  /** Intent'in kanonik beyaz-boşluk normalizasyonu; anlamsal işleme yok. */
  readonly intentLabel: string;
  /** Sabit: bu kayıt yalnızca adaydır; yazma eylemi içeremez. */
  readonly candidateOnly: true;
  readonly identifiedTargets: readonly PreflightIdentifiedTarget[];
  readonly impactCandidates: readonly PreflightImpactCandidate[];
  readonly contractChecks: readonly PreflightContractCheck[];
  readonly testPlanId: string | undefined;
  readonly requiresDisambiguation: boolean;
  readonly candidateTargets: readonly PreflightDisambiguationEntry[];
  readonly limitations: readonly string[];
  readonly sourceRevision: PreflightSourceRevision | undefined;
}
