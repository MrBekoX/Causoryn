import { WikiSearchError } from "./errors.js";
import type { WikiSearchCandidate } from "./search-ranking.js";
import { WikiPageKindSchema, WikiResolutionSchema, type WikiPageKind } from "./schema.js";

/**
 * Wiki arama filtreleri (WP4): `kinds`, `scope`, `resolution` ve çağıranın
 * çözdüğü `pageIds` (ör. dil filtresi → graph node'larının sayfa kimlikleri).
 * `revision` bu katmanda DEĞİL, çağıranda snapshot seçimine çevrilir.
 *
 * Semantik: filtreler adaylara FTS sonrası, sıralamadan ÖNCE uygulanır —
 * `totalMatches` süzülmüş kümeyi sayar, cursor/sıralama sözleşmesi değişmez
 * (aynı filtreyle aynı sorgu aynı sırayı verir). Tüm SQL statik; değerler
 * parametre olarak bağlanır; filtre değeri SQL metnine katılmaz.
 */

export interface WikiSearchFilters {
  /** Sayfa türü kümesi (boş değil). */
  readonly kinds?: readonly WikiPageKind[];
  /**
   * Workspace-göreli yol öneki: sayfanın en az bir bölümünün kanıt dosyası
   * bu yola eşit ya da bu dizinin altında olmalıdır.
   */
  readonly scope?: string;
  /** Sayfanın (giden ya da gelen) en az bir yapısal-olmayan linki bu çözümde. */
  readonly resolution?: "verified" | "heuristic" | "unresolved";
  /** Yalnızca bu sayfa kimlikleri (çağıran çözer; boş küme → sonuç yok). */
  readonly pageIds?: ReadonlySet<string>;
}

export const MAX_WIKI_SEARCH_SCOPE_LENGTH = 512;

/** Statik: yapısal (PARENT_OF) olmayan linklerin uçları, verilen çözümde. */
const SQL_RESOLUTION_PAGES = `SELECT from_page_id AS page_id
 FROM wiki_links
 WHERE wiki_snapshot_sid = ? AND resolution = ? AND kind <> 'PARENT_OF'
UNION
SELECT to_page_id AS page_id
 FROM wiki_links
 WHERE wiki_snapshot_sid = ? AND resolution = ? AND kind <> 'PARENT_OF'
   AND to_page_id IS NOT NULL`;

const SQL_SECTION_EVIDENCE = `SELECT page_id, evidence_refs_json
 FROM wiki_page_sections
 WHERE wiki_snapshot_sid = ?`;

interface FilterStatement {
  all(...params: unknown[]): unknown[];
}
interface FilterDatabase {
  prepare(sql: string): FilterStatement;
}

function invalid(message: string): WikiSearchError {
  return new WikiSearchError("wiki/invalid-field", message);
}

/** Yol önekini normalize eder; mutlak/üst-dizin/boş değerler reddedilir. */
export function normalizeWikiSearchScope(raw: string): string {
  if (typeof raw !== "string" || raw.length > MAX_WIKI_SEARCH_SCOPE_LENGTH || raw.includes("\u0000")) {
    throw invalid("scope must be a workspace-relative path prefix (at most 512 characters)");
  }
  let normalized = raw.replaceAll("\\", "/");
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  while (normalized.endsWith("/")) normalized = normalized.slice(0, -1);
  const segments = normalized.split("/");
  if (
    normalized === "" ||
    normalized.startsWith("/") ||
    /^[A-Za-z]:/.test(normalized) ||
    segments.some((segment) => segment === ".." || segment === "." || segment === "")
  ) {
    throw invalid(
      "scope must be a non-empty workspace-relative path prefix without '..', '.', empty segments or a drive/absolute root",
    );
  }
  return normalized;
}

/** Filtreleri doğrular; etkin filtre yoksa `undefined` döner. */
export function validateWikiSearchFilters(
  filters: WikiSearchFilters | undefined,
): WikiSearchFilters | undefined {
  if (filters === undefined) return undefined;
  const out: {
    kinds?: readonly WikiPageKind[];
    scope?: string;
    resolution?: NonNullable<WikiSearchFilters["resolution"]>;
    pageIds?: ReadonlySet<string>;
  } = {};
  if (filters.kinds !== undefined) {
    const parsed = WikiPageKindSchema.array().min(1).max(WikiPageKindSchema.options.length).safeParse(
      filters.kinds,
    );
    if (!parsed.success) throw invalid("kinds must be a non-empty list of valid wiki page kinds");
    out.kinds = [...new Set(parsed.data)].sort();
  }
  if (filters.scope !== undefined) out.scope = normalizeWikiSearchScope(filters.scope);
  if (filters.resolution !== undefined) {
    const parsed = WikiResolutionSchema.safeParse(filters.resolution);
    if (!parsed.success) throw invalid("resolution must be verified, heuristic or unresolved");
    out.resolution = parsed.data;
  }
  if (filters.pageIds !== undefined) out.pageIds = filters.pageIds;
  return Object.keys(out).length === 0 ? undefined : out;
}

function pageIdsOf(rows: unknown[]): Set<string> {
  const ids = new Set<string>();
  for (const row of rows) {
    const pageId = (row as { page_id?: unknown } | null)?.page_id;
    if (typeof pageId === "string") ids.add(pageId);
  }
  return ids;
}

/** Sayfaların kanıt dosya yolları (bozuk JSON → wiki/storage-corrupt). */
function evidencePathsByPage(rows: unknown[]): Map<string, string[]> {
  const byPage = new Map<string, string[]>();
  for (const row of rows) {
    const record = row as { page_id?: unknown; evidence_refs_json?: unknown } | null;
    if (typeof record?.page_id !== "string" || typeof record.evidence_refs_json !== "string") {
      throw new WikiSearchError("wiki/storage-corrupt", "section evidence row has an unexpected shape");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(record.evidence_refs_json);
    } catch {
      throw new WikiSearchError("wiki/storage-corrupt", `evidence_refs_json could not be parsed: ${record.page_id}`);
    }
    if (!Array.isArray(parsed)) {
      throw new WikiSearchError("wiki/storage-corrupt", `evidence_refs_json must be an array: ${record.page_id}`);
    }
    const list = byPage.get(record.page_id) ?? [];
    for (const ref of parsed) {
      const path = (ref as { relativePath?: unknown } | null)?.relativePath;
      if (typeof path === "string") list.push(path);
    }
    byPage.set(record.page_id, list);
  }
  return byPage;
}

/** Sayfa → kanıt dosya yolları (bir snapshot'ın tüm bölümleri; çağıran snapshot başına önbelleğe alabilir). */
export type WikiEvidencePaths = ReadonlyMap<string, readonly string[]>;

/** Bir snapshot'ın bölüm kanıt yollarını okur (tam tarama: önbellekleme çağıranın işi). */
export function readWikiEvidencePaths(db: FilterDatabase, sid: number): WikiEvidencePaths {
  return evidencePathsByPage(db.prepare(SQL_SECTION_EVIDENCE).all(sid));
}

function inScope(path: string, scope: string): boolean {
  const normalized = path.replaceAll("\\", "/");
  return normalized === scope || normalized.startsWith(`${scope}/`);
}

/**
 * Süzülmüş adaylar (sıra korunur; sıralamayı çağıran yapar). `evidencePaths`
 * verilirse `scope` süzgeci snapshot'ın kanıt yollarını oradan alır (çağıran
 * snapshot kimliğiyle önbelleğe alır); verilmezse her çağrıda okunur.
 */
export function applyWikiSearchFilters(
  db: FilterDatabase,
  sid: number,
  candidates: readonly WikiSearchCandidate[],
  filters: WikiSearchFilters | undefined,
  evidencePaths?: () => WikiEvidencePaths,
): WikiSearchCandidate[] {
  if (filters === undefined) return [...candidates];
  let kept = [...candidates];
  if (filters.kinds !== undefined) {
    const kinds = new Set<string>(filters.kinds);
    kept = kept.filter((candidate) => kinds.has(candidate.kind));
  }
  const pageIds = filters.pageIds;
  if (pageIds !== undefined) {
    kept = kept.filter((candidate) => pageIds.has(candidate.pageId));
  }
  if (filters.resolution !== undefined && kept.length > 0) {
    const resolved = pageIdsOf(
      db.prepare(SQL_RESOLUTION_PAGES).all(sid, filters.resolution, sid, filters.resolution),
    );
    kept = kept.filter((candidate) => resolved.has(candidate.pageId));
  }
  const scope = filters.scope;
  if (scope !== undefined && kept.length > 0) {
    const pathsByPage = evidencePaths === undefined ? readWikiEvidencePaths(db, sid) : evidencePaths();
    kept = kept.filter((candidate) =>
      (pathsByPage.get(candidate.pageId) ?? []).some((path) => inScope(path, scope)),
    );
  }
  return kept;
}
