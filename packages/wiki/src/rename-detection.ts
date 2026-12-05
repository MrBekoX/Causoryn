/**
 * Rename detection — TŞ v2.1 §16A.1: bir sayfanın pageId'si iki yayımlanmış
 * WikiSnapshot arasında değişirse (node yeniden adlandırma/taşıma) eski
 * kimlik `wiki_aliases` içine `candidate_redirect` olarak yazılır; kesin
 * eşleme yoksa SESSİZ eşleme yapılmaz (§16A.10 belirsizlik).
 *
 * Saf ve deterministiktir: girdi yalnızca iki projeksiyonun yapısal
 * görünümüdür (sayfa kimliği/tür/slug + bölüm kanıt yolları). Bir çift
 * ancak (1) aynı sayfa türü, (2) eski kimlik yeni snapshot'ta yok / yeni
 * kimlik eski snapshot'ta yok, (3) AYNI ve BOŞ OLMAYAN kanıt dosyası
 * kümesi, (4) bu üçlüyü paylaşan tam olarak bir eski ve bir yeni sayfa
 * varsa eşleşir. Belirsiz/çoklu durumlar yazılmaz.
 */

import { byString } from "./projection-context.js";

/** Tek yayında yazılacak en çok alias (sınırlı iş). */
export const WIKI_RENAME_LIMIT = 200;

/** Eşleme güveni: kesin değil → link çözümü verified yerine heuristic'e düşer. */
export const WIKI_RENAME_CONFIDENCE = 0.9;

export interface WikiRenameView {
  readonly pages: readonly {
    readonly id: string;
    readonly kind: string;
    readonly slug: string;
  }[];
  readonly sections: readonly {
    readonly pageId: string;
    readonly evidenceRefs: readonly { readonly relativePath: string }[];
  }[];
}

export interface WikiRenameCandidate {
  readonly oldPageId: string;
  readonly oldSlug: string;
  readonly newPageId: string;
  readonly matchConfidence: number;
}

/** Sayfa → kanıt dosya imzası (boş küme → undefined). */
function evidenceSignatures(view: WikiRenameView): Map<string, string> {
  const pathsByPage = new Map<string, Set<string>>();
  for (const section of view.sections) {
    for (const ref of section.evidenceRefs) {
      const set = pathsByPage.get(section.pageId) ?? new Set<string>();
      set.add(ref.relativePath);
      pathsByPage.set(section.pageId, set);
    }
  }
  const signatures = new Map<string, string>();
  for (const [pageId, paths] of pathsByPage) {
    signatures.set(pageId, [...paths].sort(byString).join("\n"));
  }
  return signatures;
}

export function detectWikiRenames(
  previous: WikiRenameView,
  next: WikiRenameView,
): readonly WikiRenameCandidate[] {
  const nextIds = new Set(next.pages.map((page) => page.id));
  const previousIds = new Set(previous.pages.map((page) => page.id));
  const previousSignatures = evidenceSignatures(previous);
  const nextSignatures = evidenceSignatures(next);

  const vanished = new Map<string, { id: string; slug: string }[]>();
  for (const page of previous.pages) {
    if (nextIds.has(page.id)) continue;
    const signature = previousSignatures.get(page.id);
    if (signature === undefined) continue;
    const key = `${page.kind}\u0000${signature}`;
    vanished.set(key, [...(vanished.get(key) ?? []), { id: page.id, slug: page.slug }]);
  }
  const appeared = new Map<string, string[]>();
  for (const page of next.pages) {
    if (previousIds.has(page.id)) continue;
    const signature = nextSignatures.get(page.id);
    if (signature === undefined) continue;
    const key = `${page.kind}\u0000${signature}`;
    appeared.set(key, [...(appeared.get(key) ?? []), page.id]);
  }

  const candidates: WikiRenameCandidate[] = [];
  for (const [key, olds] of vanished) {
    const news = appeared.get(key);
    const oldPage = olds[0];
    const newId = news?.[0];
    if (olds.length !== 1 || news?.length !== 1 || oldPage === undefined || newId === undefined) {
      continue;
    }
    candidates.push({
      oldPageId: oldPage.id,
      oldSlug: oldPage.slug,
      newPageId: newId,
      matchConfidence: WIKI_RENAME_CONFIDENCE,
    });
  }
  return candidates
    .sort((a, b) => byString(a.oldPageId, b.oldPageId))
    .slice(0, WIKI_RENAME_LIMIT);
}
