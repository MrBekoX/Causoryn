/**
 * Sabit tool hata kodları (TŞ v2.1 §10.1) — Faz A/B dilimlerinin kullandığı
 * alt küme + sprint-3 Faz C dilimi eklemeleri + ÜÇ proje uzantısı.
 * Kodlar envelope.error.code ile taşınır; stack trace MCP sonucuna
 * yazılmaz (TŞ §10.1).
 *
 * Sprint-3 Faz C diliminde kod tablosuna ÜÇ giriş eklendi (hepsi birincil
 * kaynak raw/Causoryn_Teknik_Dokuman_v2.1.pdf s.9 §10.1 sabit listesinden
 * doğrulanmıştır — takım denetimi bulgusu sonrası yeniden çıkarıldı):
 * - POLICY_INVALID: TŞ §10.1 SABİT listesinde ZATEN vardır; bu dilimde ilk
 *   kez kullanıldı (causoryn_check_architecture: `.causoryn/
 *   architecture.rules.yaml` / baseline YAML çözümleme ve şema reddi +
 *   policy dosyası yokluğu — packages/graph guard-policy-schema.ts
 *   `guard/...` kodlarının MCP eşlemesi).
 * - INVALID_REVISION: TŞ §10.1 SABİT listesinde ZATEN vardır; bu dilimde
 *   ilk kez kullanıldı (causoryn_compare_architecture /
 *   causoryn_architecture_timeline: çözümlenemeyen ref ya da ref'te
 *   analiz edilebilir `.causoryn/architecture-snapshot.json` blob'u yok —
 *   git-read/timeline `compare/*` + `timeline/invalid-range` kodlarının
 *   MCP eşlemesi).
 * - EXPORT_NOT_ALLOWED: TŞ §10.1 SABİT listesinde ZATEN vardır; bu dilimde
 *   ilk kez kullanıldı (causoryn_export_documentation: hedef dizinin
 *   beyanlı output.allowedOutputDirs listesinde olmaması — @causoryn/
 *   workspace OutputAccessPolicy `workspace/output-not-authorized`
 *   kararının MCP eşlemesi). Takım denetimi bulgusu: export yazma reddi için
 *   YENİ bir uzantı kodu (OUTPUT_NOT_AUTHORIZED) basmak K-008 örüntüsünün
 *   önkoşulunu ("TŞ listesinde uygun kod yok") ihlal ederdi — adı ve TŞ
 *   §16 konumu gereği EXPORT_NOT_ALLOWED tam karşılıktır.
 * - WIKI_PAGE_NOT_FOUND: TŞ §10.1 SABİT listesinde ZATEN vardır (s.9,
 *   birincil kaynak doğrulaması: plugin-package.test.ts
 *   TSH_BASE_ERROR_CODES); sprint-4 W5'te (Faz C2 Living Wiki) İLK KEZ
 *   kullanıldı — WikiSnapshot'ta olmayan sayfa/parentId/pageId kimlikleri
 *   bu sabit kodla raporlanır (takım denetimi bulgusu: sayfa kimliği için
 *   EVIDENCE_NOT_FOUND uzantı kodunu kullanmak K-008 örüntüsünün
 *   önkoşulunu ihlal ederdi; TŞ listesinde bire bir kod vardı).
 *   WIKI_BROKEN_LINK TŞ sabit kodu HÂLÂ kullanılmaz: bozuk link
 *   hata değil veri yüzeyine (brokenLinkDiagnostics, K-013 #4) gider.
 * - WIKI_REVISION_NOT_AVAILABLE ve WIKI_NOTE_CONFLICT: TŞ §10.1 SABİT
 *   listesinde ZATEN vardır (s.9); WP4 (kapı 9) ile İLK KEZ kullanıldı —
 *   saklanmayan (prune edilmiş / hiç üretilmemiş) wiki revizyonu
 *   (causoryn_wiki_diff, causoryn_wiki_search revision filtresi) ve
 *   causoryn_wiki_annotate'in annotationVersion CAS uyuşmazlığı. Yeni
 *   uzantı kodu basılmadı (K-008 örüntüsü).
 * - CONTRACT_PARSE_FAILED: TŞ §10.1 SABİT listesinde ZATEN vardır (s.9,
 *   birincil kaynak doğrulaması: plugin-package.test.ts
 *   TSH_BASE_ERROR_CODES); sprint-5 Faz D'de (D2/D3 sözleşme araçları:
 *   causoryn_check_contracts, causoryn_detect_contract_drift) İLK KEZ
 *   kullanıldı — spec dosyasının parse/şema reddi (packages/contracts
 *   ContractDiscoveryError "contracts/spec-yaml-invalid" |
 *   "contracts/spec-json-invalid" | "contracts/spec-invalid" |
 *   "contracts/unsupported-spec" kodlarının MCP eşlemesi). Yeni uzantı
 *   kodu basılmaz: TŞ listesinde bire bir kod vardır (K-008 örüntüsü).
 *
 * Uzantı notu (dürüstlük): TŞ §10.1 sabit kod listesinde INVALID_ARGUMENT,
 * EVIDENCE_NOT_FOUND ve SYMBOL_NOT_FOUND YOKTUR. Görev sözleşmeleri
 * (1) geçersiz araç girdisi, (2) causoryn_get_evidence'ta bulunamayan
 * kimlik (sprint-1 görev 7), (3) causoryn_get_symbol_context'te
 * bulunamayan sembol (sprint-2 B5) için sabit envelope kodları istediğinden
 * üçü proje uzantısı olarak eklenmiştir; şema reddi SDK düzeyinde isError
 * dönerken, şemayı geçen anlamsal girdi hataları INVALID_ARGUMENT ile,
 * snapshot'ta olmayan node/edge/evidence kimlikleri EVIDENCE_NOT_FOUND ile,
 * snapshot'ta olmayan sembol kimlik/adları SYMBOL_NOT_FOUND ile raporlanır.
 * Beyanlı olmayan output hedefi ise EXPORT_NOT_ALLOWED (sabit) ile
 * raporlanır — uzantı kodu gerektirmez.
 *
 * ADR durumu: `INVALID_ARGUMENT` + `EVIDENCE_NOT_FOUND` K-008 ile,
 * `SYMBOL_NOT_FOUND` ise K-011 (`wiki/decisions.md:37`) ile karara
 * bağlanmıştır.
 *
 * UNSUPPORTED_LANGUAGE notu: kod TŞ §10.1 sabit taban listesinden korunur.
 * Eksik/çöken worker'lar adapter fallback (L0/L1) ile düştüğü için indeksleme
 * bu kodu fırlatmaz; kod yalnızca açık bir dil filtresi hiçbir analyzer'ın
 * kapsamadığı bir dili adlandırdığında fırlatılır (WP2/A8:
 * tools/shared/language-filter.ts, şu an causoryn_wiki_search.language).
 */
export const CAUSORYN_TOOL_ERROR_CODES = [
  "WORKSPACE_NOT_AUTHORIZED",
  "PATH_DENIED",
  "INDEX_NOT_READY",
  "AMBIGUOUS_SYMBOL",
  "LIMIT_EXCEEDED",
  "INVALID_ARGUMENT",
  "EVIDENCE_NOT_FOUND",
  "SYMBOL_NOT_FOUND",
  "POLICY_INVALID",
  "INVALID_REVISION",
  "EXPORT_NOT_ALLOWED",
  "WIKI_PAGE_NOT_FOUND",
  "WIKI_REVISION_NOT_AVAILABLE",
  "WIKI_NOTE_CONFLICT",
  "CONTRACT_PARSE_FAILED",
  "UNSUPPORTED_LANGUAGE",
  "INTERNAL_ERROR",
] as const;

export type CausorynToolErrorCode = (typeof CAUSORYN_TOOL_ERROR_CODES)[number];

/**
 * Deterministic error-code -> (retryable, userAction) guidance table carried
 * on every error envelope.
 */
export const TOOL_ERROR_GUIDANCE: Readonly<
  Record<CausorynToolErrorCode, { readonly retryable: boolean; readonly userAction: string }>
> = {
  WORKSPACE_NOT_AUTHORIZED: {
    retryable: false,
    userAction:
      "Authorize the workspace root using --root <path>, --allow-cwd, MCP roots/list, or allowRoots in CAUSORYN_CONFIG",
  },
  PATH_DENIED: {
    retryable: false,
    userAction:
      "Verify the path stays within the authorized workspace root and is not excluded by ignore or binary rules",
  },
  INDEX_NOT_READY: {
    retryable: true,
    userAction:
      'Wait for indexing to finish (see causoryn_status), or queue one with causoryn_status action "refresh", then retry',
  },
  AMBIGUOUS_SYMBOL: {
    retryable: false,
    userAction:
      "Narrow the query with kind, limit, or pathPrefix, or pick one of the returned candidate symbol IDs",
  },
  LIMIT_EXCEEDED: {
    retryable: false,
    userAction:
      "Lower the requested limit below the configured ceiling (e.g. maxNodes, maxSymbols, or maxFileBytes)",
  },
  INVALID_ARGUMENT: {
    retryable: false,
    userAction: "Fix the invalid input argument(s) and retry",
  },
  EVIDENCE_NOT_FOUND: {
    retryable: false,
    userAction:
      'Use node, edge, finding, or evidence IDs from the current snapshot; if stale, call causoryn_status with action "refresh" and retry',
  },
  SYMBOL_NOT_FOUND: {
    retryable: false,
    userAction:
      'Use symbolId values from causoryn_map_system or causoryn_find_symbols; if the codebase changed, call causoryn_status with action "refresh" and retry',
  },
  POLICY_INVALID: {
    retryable: false,
    userAction:
      "Fix .causoryn/architecture.rules.yaml (and .causoryn/architecture.baseline.yaml if present), or create the policy file if missing",
  },
  INVALID_REVISION: {
    retryable: false,
    userAction:
      "Provide a valid git commit, branch, tag, or working-tree ref with an analyzable architecture snapshot",
  },
  EXPORT_NOT_ALLOWED: {
    retryable: false,
    userAction:
      "Add the destination directory to output.allowedOutputDirs in the server configuration",
  },
  WIKI_PAGE_NOT_FOUND: {
    retryable: false,
    userAction:
      "Use pageId values returned by causoryn_wiki_get_tree; if querying an older WikiSnapshot, retry against the latest snapshot",
  },
  WIKI_REVISION_NOT_AVAILABLE: {
    retryable: false,
    userAction:
      "List the retained revisions with causoryn_wiki_get_versions and use one of its wikiSnapshotId or revisionRef values; older wiki snapshots are pruned (the newest 20 are kept), so run causoryn_wiki_build to capture the current revision",
  },
  WIKI_NOTE_CONFLICT: {
    retryable: false,
    userAction:
      "The note changed after you read it; fetch the current annotationVersion with causoryn_wiki_get_page and repeat the change with that value as expectedVersion",
  },
  CONTRACT_PARSE_FAILED: {
    retryable: false,
    userAction:
      "Fix the contract specification file (OpenAPI, AsyncAPI, JSON Schema, SQL, or Protobuf) or reduce its size below the configured limit",
  },
  UNSUPPORTED_LANGUAGE: {
    retryable: false,
    userAction:
      "Call causoryn_status to inspect the analyzed languages and coverage levels, then pass one of them as the language filter or leave the filter out",
  },
  INTERNAL_ERROR: {
    retryable: true,
    userAction: "Retry the request; if the error persists, inspect the server stderr logs",
  },
};

/** Retry guidance carried on every error envelope. */
export interface ErrorGuidance {
  readonly retryable: boolean;
  readonly userAction: string;
}

/** Sabit rehber kaydından retryable/userAction kopyalar (deterministik). */
export function toolErrorGuidance(code: CausorynToolErrorCode): ErrorGuidance {
  return TOOL_ERROR_GUIDANCE[code];
}

/**
 * Uygulama servisi hataları. `details` verilirse envelope.data'ya yazılır
 * (örn. AMBIGUOUS_SYMBOL adayları — TŞ §10.3 requiresDisambiguation
 * deseni); aksi halde hata envelope'unda data null'dır.
 */
export class CausorynToolError extends Error {
  readonly code: CausorynToolErrorCode;
  readonly details: Readonly<Record<string, unknown>> | undefined;
  private ownGuidance: ErrorGuidance | undefined;

  constructor(
    code: CausorynToolErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "CausorynToolError";
    this.code = code;
    this.details = details;
  }

  /**
   * Retry guidance of this one error, when it differs from the fixed table. The
   * table says "not retryable" for LIMIT_EXCEEDED (lower the request); a
   * saturated server is a transient condition the caller can simply retry, so
   * the call limiter builds its errors with `withGuidance`.
   */
  get guidance(): ErrorGuidance | undefined {
    return this.ownGuidance;
  }

  /** An error that carries its own retry guidance (an options object, so no positional placeholders). */
  static withGuidance(options: {
    readonly code: CausorynToolErrorCode;
    readonly message: string;
    readonly guidance: ErrorGuidance;
    readonly details?: Readonly<Record<string, unknown>>;
  }): CausorynToolError {
    const error = new CausorynToolError(options.code, options.message, options.details);
    error.ownGuidance = options.guidance;
    return error;
  }
}
