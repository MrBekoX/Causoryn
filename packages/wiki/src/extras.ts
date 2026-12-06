import { canonicalJson, sha256Hex, utf8Encode } from "@causoryn/domain";
import { z } from "zod";

import { WikiProjectionError } from "./errors.js";

/**
 * WikiProjectionExtras — graph-dışı kaynaklardan (iş akışı / onboarding /
 * timeline motorları, `.causoryn/architecture.rules.yaml`) gelen, SINIRLI ve
 * doğrulanmış girdi (WP4 / B12; TŞ v2.1 §16A.1 business_flow, timeline,
 * onboarding, policy sayfa türleri).
 *
 * Katman kuralı (ADR-014): bu paket graph/storage'a bağlanmaz. Motorlar
 * Ring 3'te (mcp-server) çalışır ve sonucu bu DTO'lara indirger; şablonlar
 * burada (versiyonlu) kalır. Her metin alanı tek satıra indirilir ve
 * kısaltılır (markdown enjeksiyonu için satır sonu/kontrol karakteri yok);
 * her koleksiyonun sert üst sınırı vardır. Çıktı deterministiktir.
 */

export const WIKI_EXTRAS_LIMITS = {
  text: 300,
  flows: 60,
  flowSteps: 24,
  flowEvidence: 20,
  entryPoints: 20,
  learningSteps: 20,
  criticalFlows: 3,
  criticalFlowSteps: 12,
  riskAreas: 5,
  timelinePoints: 8,
  timelineIntervals: 7,
  policyRules: 100,
} as const;

const L = WIKI_EXTRAS_LIMITS;

/**
 * Boşluk gibi davranan kod noktaları: C0 kontrolleri ve boşluk, DEL ve C1
 * kontrolleri (NEL = U+0085 dahil), no-break space (U+00A0), satır ve paragraf
 * ayırıcıları (U+2028, U+2029). Kaynakta görünmez karakter bulunmasın diye
 * sayısal kodla yazılır.
 */
function isSeparatorCode(code: number): boolean {
  return (
    code <= 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0xa0 ||
    code === 0x2028 ||
    code === 0x2029
  );
}

/** Tek satıra indirger, kontrol karakterlerini atar, `max` ile keser. */
export function sanitizeWikiExtrasText(raw: string, max: number = L.text): string {
  let out = "";
  let pendingSpace = false;
  for (const char of raw) {
    const code = char.codePointAt(0) ?? 0;
    if (isSeparatorCode(code)) {
      pendingSpace = out.length > 0;
      continue;
    }
    if (pendingSpace) {
      out += " ";
      pendingSpace = false;
    }
    out += char;
  }
  if (out.length === 0) return "-";
  return out.length > max ? `${out.slice(0, Math.max(1, max - 1))}…` : out;
}

const text = (max: number = L.text): z.ZodPipe<z.ZodString, z.ZodTransform<string, string>> =>
  z.string().transform((value) => sanitizeWikiExtrasText(value, max));

const count = z.number().int().nonnegative();
const ResolutionSchema = z.enum(["verified", "heuristic", "unresolved"]);

const FlowStepSchema = z.strictObject({
  from: text(),
  to: text().nullable(),
  edgeKind: text(40).nullable(),
  resolution: ResolutionSchema.nullable(),
  gap: text().optional(),
});

const FlowSchema = z.strictObject({
  seed: text(),
  terminal: text(),
  certainty: z.enum(["verified", "heuristic", "possible", "gap"]),
  hopCount: count,
  truncated: z.boolean(),
  steps: z.array(FlowStepSchema).max(L.flowSteps),
  evidenceIds: z.array(z.string().min(1).max(200)).max(L.flowEvidence),
});

const BusinessFlowsSchema = z.strictObject({
  flows: z.array(FlowSchema).max(L.flows),
  /** Üst sınır yüzünden gösterilmeyen akış sayısı. */
  omitted: count,
});

const OnboardingSchema = z.strictObject({
  entryPoints: z
    .array(
      z.strictObject({
        name: text(),
        kind: text(40),
        reason: text(80),
        path: text().optional(),
      }),
    )
    .max(L.entryPoints),
  learningOrder: z
    .array(
      z.strictObject({
        order: z.number().int().positive(),
        name: text(),
        kind: text(40),
        path: text().optional(),
        cycleSize: z.number().int().positive(),
      }),
    )
    .max(L.learningSteps),
  criticalFlows: z
    .array(
      z.strictObject({
        entry: text(),
        steps: z.array(text()).max(L.criticalFlowSteps),
      }),
    )
    .max(L.criticalFlows),
  riskAreas: z
    .array(
      z.strictObject({
        name: text(),
        kind: text(40),
        unresolvedEdgeCount: count,
      }),
    )
    .max(L.riskAreas),
});

const TimelineSchema = z.strictObject({
  requestedPoints: count,
  analyzedPoints: count,
  /**
   * Saklanan ama commit kimliği olmadığı için (ör. revision verilmeden alınan
   * `working-tree` derlemeleri) ya da çözümlenemediği için zaman çizelgesine
   * alınmayan revizyon sayısı. Yoksa/0 ise satır yazılmaz.
   */
  skippedRefs: count.optional(),
  points: z
    .array(
      z.strictObject({
        ref: text(80),
        status: z.enum(["analyzed", "unanalyzed"]),
        nodeCount: count.optional(),
        edgeCount: count.optional(),
        reason: text().optional(),
      }),
    )
    .max(L.timelinePoints),
  intervals: z
    .array(
      z.strictObject({
        fromRef: text(80),
        toRef: text(80),
        kind: z.enum(["diff", "unanalyzed"]),
        added: count.optional(),
        removed: count.optional(),
        changed: count.optional(),
        reason: text().optional(),
      }),
    )
    .max(L.timelineIntervals),
});

const PolicyRuleSchema = z.strictObject({
  id: text(120),
  ruleType: text(40),
  severity: text(20),
  description: text().optional(),
  scope: text(120).optional(),
  from: text(120).optional(),
  to: text(120).optional(),
  edgeKinds: z.array(text(40)).max(20),
});

const PoliciesSchema = z.strictObject({
  rules: z.array(PolicyRuleSchema).max(L.policyRules),
  /** Üst sınır yüzünden gösterilmeyen kural sayısı. */
  omitted: count,
  /** Dosya göreli yolu (kanıt satırı; workspace-relative). */
  sourcePath: text(120),
});

/** Dürüst degrade nedenleri: veri yoksa NEDEN yok (§16A.1). */
const NoDataReasonsSchema = z.strictObject({
  business_flow: text().optional(),
  onboarding: text().optional(),
  timeline: text().optional(),
  policy: text().optional(),
});

export const WikiProjectionExtrasSchema = z.strictObject({
  businessFlows: BusinessFlowsSchema.optional(),
  onboarding: OnboardingSchema.optional(),
  timeline: TimelineSchema.optional(),
  policies: PoliciesSchema.optional(),
  noData: NoDataReasonsSchema.optional(),
});

export type WikiProjectionExtras = z.output<typeof WikiProjectionExtrasSchema>;
export type WikiProjectionExtrasInput = z.input<typeof WikiProjectionExtrasSchema>;
export type WikiPolicyRuleExtra = z.output<typeof PolicyRuleSchema>;

/** Girdiyi doğrular + normalize eder (metinler temizlenir); geçersizse fırlatır. */
export function parseWikiProjectionExtras(
  input: WikiProjectionExtrasInput,
): WikiProjectionExtras {
  const parsed = WikiProjectionExtrasSchema.safeParse(input);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new WikiProjectionError(
      "wiki/invalid-input",
      `WikiProjectionExtras validation failed: ${detail}`,
    );
  }
  return parsed.data;
}

/** Hiçbir veri ve hiçbir neden taşımayan extras "yok" sayılır (kimlik değişmez). */
export function isEmptyWikiExtras(extras: WikiProjectionExtras): boolean {
  return (
    extras.businessFlows === undefined &&
    extras.onboarding === undefined &&
    extras.timeline === undefined &&
    extras.policies === undefined &&
    (extras.noData === undefined || Object.keys(extras.noData).length === 0)
  );
}

/** Normalize edilmiş extras'ın deterministik özeti (WikiSnapshot kimliğine karışır). */
export function wikiExtrasDigest(extras: WikiProjectionExtras): string {
  return sha256Hex(utf8Encode(canonicalJson(extras as never)));
}
