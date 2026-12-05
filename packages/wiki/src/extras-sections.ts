import { canonicalJson } from "@causoryn/domain";

import type { WikiPolicyRuleExtra, WikiProjectionExtras } from "./extras.js";
import {
  byString,
  draft,
  emptyDraft,
  evidenceRefsForIds,
  wikiChildPageId,
  wikiRootPageIdFor,
  wikiSlugify,
  wikiStructuralNoDataDetail,
  type WikiBuildContext,
  type WikiSectionDraft,
} from "./projection-context.js";
import type { WikiPageKind } from "./schema.js";
import { WIKI_ROOT_CATEGORIES } from "./taxonomy.js";

/**
 * Extras → bölüm şablonları (WP4 / B12). Şablonlar burada versiyonludur
 * (`WIKI_TEMPLATE_VERSION`); veri `WikiProjectionExtras` DTO'larından gelir.
 * Her çıktı deterministiktir (girdi sırası korunur, sıralama motor tarafında
 * kanoniktir); veri yoksa bölüm `no_data` kalır ve ASLA doldurulmaz (§16A.1).
 */

const POLICY_CATEGORY_KEY = "contracts-policies";

function resolutionTag(resolution: string | null): string {
  return resolution === null ? "" : ` [${resolution}]`;
}

function businessFlowsSection(
  ctx: WikiBuildContext,
  data: NonNullable<WikiProjectionExtras["businessFlows"]>,
): WikiSectionDraft {
  if (data.flows.length === 0) return emptyDraft("flows");
  const lines: string[] = [];
  const evidenceIds: string[] = [];
  let partial = false;
  for (const flow of data.flows) {
    const flags = [
      flow.certainty,
      `${String(flow.hopCount)} hop`,
      ...(flow.truncated ? ["truncated"] : []),
    ];
    lines.push(`- ${flow.seed} → ${flow.terminal} (${flags.join(", ")})`);
    if (flow.steps.some((step) => step.gap !== undefined || step.resolution === "unresolved")) {
      partial = true;
    }
    flow.steps.forEach((step, index) => {
      const position = String(index + 1);
      lines.push(
        step.gap === undefined
          ? `  ${position}. ${step.edgeKind ?? "EDGE"}: ${step.from} → ${step.to ?? "?"}${resolutionTag(step.resolution)}`
          : `  ${position}. gap at ${step.from}: ${step.gap}`,
      );
    });
    evidenceIds.push(...flow.evidenceIds);
  }
  if (data.omitted > 0) {
    lines.push(`- ${String(data.omitted)} more flow(s) not shown (limit)`);
  }
  return draft(
    "flows",
    partial ? "partial" : "ok",
    lines.join("\n"),
    evidenceRefsForIds(ctx, evidenceIds),
  );
}

function onboardingSections(
  data: NonNullable<WikiProjectionExtras["onboarding"]>,
): WikiSectionDraft[] {
  const entry =
    data.entryPoints.length === 0
      ? emptyDraft("entry-points")
      : draft(
          "entry-points",
          "ok",
          data.entryPoints
            .map(
              (item) =>
                `- ${item.name} (${item.kind}, ${item.reason})${item.path === undefined ? "" : ` — ${item.path}`}`,
            )
            .join("\n"),
        );
  const path =
    data.learningOrder.length === 0
      ? emptyDraft("path")
      : draft(
          "path",
          "ok",
          data.learningOrder
            .map(
              (item) =>
                `${String(item.order)}. ${item.name} (${item.kind})${item.cycleSize > 1 ? ` — cycle of ${String(item.cycleSize)}` : ""}${item.path === undefined ? "" : ` — ${item.path}`}`,
            )
            .join("\n"),
        );
  const flows =
    data.criticalFlows.length === 0
      ? emptyDraft("critical-flows")
      : draft(
          "critical-flows",
          "ok",
          data.criticalFlows
            .map((flow) => `- ${flow.entry}: ${flow.steps.join(" → ")}`)
            .join("\n"),
        );
  const risks =
    data.riskAreas.length === 0
      ? emptyDraft("risk-areas")
      : draft(
          "risk-areas",
          "partial",
          data.riskAreas
            .map(
              (item) =>
                `- ${item.name} (${item.kind}): ${String(item.unresolvedEdgeCount)} unresolved edge(s)`,
            )
            .join("\n"),
        );
  return [entry, path, flows, risks];
}

function timelineSections(
  data: NonNullable<WikiProjectionExtras["timeline"]>,
): WikiSectionDraft[] {
  const commits =
    data.points.length === 0
      ? emptyDraft("commits")
      : draft(
          "commits",
          data.points.some((point) => point.status === "unanalyzed") ? "partial" : "ok",
          [
            ...data.points.map((point) =>
              point.status === "analyzed"
                ? `- ${point.ref}: ${String(point.nodeCount ?? 0)} node, ${String(point.edgeCount ?? 0)} edge`
                : `- ${point.ref}: not analyzed${point.reason === undefined ? "" : ` (${point.reason})`}`,
            ),
            `- Points: ${String(data.analyzedPoints)} analyzed of ${String(data.requestedPoints)} requested`,
            ...(data.skippedRefs === undefined || data.skippedRefs === 0
              ? []
              : [
                  `- ${String(data.skippedRefs)} retained revision(s) skipped: not a commit id (for example a build without a revision label) or not resolvable in git`,
                ]),
          ].join("\n"),
        );
  const changes =
    data.intervals.length === 0
      ? emptyDraft("changes")
      : draft(
          "changes",
          data.intervals.some((interval) => interval.kind === "unanalyzed")
            ? "partial"
            : "ok",
          data.intervals
            .map((interval) =>
              interval.kind === "diff"
                ? `- ${interval.fromRef} → ${interval.toRef}: +${String(interval.added ?? 0)} / -${String(interval.removed ?? 0)} / ~${String(interval.changed ?? 0)} node`
                : `- ${interval.fromRef} → ${interval.toRef}: not comparable${interval.reason === undefined ? "" : ` (${interval.reason})`}`,
            )
            .join("\n"),
        );
  return [commits, changes];
}

/** Extras taşıyan kök sayfa türleri (incremental seçimde her zaman yeniden hesaplanır). */
export const WIKI_EXTRAS_ROOT_KINDS: readonly WikiPageKind[] = [
  "business_flow",
  "timeline",
  "onboarding",
  "contract",
];

/**
 * Extras'ın kök kategoriye ait bölümleri; veri yoksa `undefined` (çağıran
 * varsayılan `no_data` şablonuna düşer). `contract` kökü için YALNIZCA ek
 * `policies` bölümü döner (graph'tan gelen `contracts` bölümü çağıranındır).
 */
export function wikiExtrasRootSections(
  ctx: WikiBuildContext,
  kind: WikiPageKind,
  extras: WikiProjectionExtras | undefined,
): WikiSectionDraft[] | undefined {
  if (extras === undefined) return undefined;
  switch (kind) {
    case "business_flow":
      return extras.businessFlows === undefined || extras.businessFlows.flows.length === 0
        ? undefined
        : [businessFlowsSection(ctx, extras.businessFlows)];
    case "onboarding": {
      const data = extras.onboarding;
      if (
        data === undefined ||
        (data.entryPoints.length === 0 &&
          data.learningOrder.length === 0 &&
          data.criticalFlows.length === 0 &&
          data.riskAreas.length === 0)
      ) {
        return undefined;
      }
      return onboardingSections(data);
    }
    case "timeline":
      return extras.timeline === undefined || extras.timeline.points.length === 0
        ? undefined
        : timelineSections(extras.timeline);
    case "contract":
      return extras.policies === undefined || extras.policies.rules.length === 0
        ? undefined
        : [
            draft(
              "policies",
              extras.policies.omitted > 0 ? "partial" : "ok",
              [
                ...extras.policies.rules.map(
                  (rule) => `- ${rule.id} (${rule.ruleType}, ${rule.severity})`,
                ),
                ...(extras.policies.omitted > 0
                  ? [`- ${String(extras.policies.omitted)} more rule(s) not shown (limit)`]
                  : []),
                `- Source: ${extras.policies.sourcePath}`,
              ].join("\n"),
            ),
          ];
    default:
      return undefined;
  }
}

/**
 * Yapısal `no_data` kökü için dürüst degrade nedeni. Extras verilmediyse
 * eski sabit metin; verildiyse (ve bölüm veri taşımıyorsa) extras'ın nedeni
 * ya da eski sabit metin; bölüm veri taşıyorsa `undefined`.
 */
export function wikiRootNoDataDetail(
  ctx: WikiBuildContext,
  kind: WikiPageKind,
  extras: WikiProjectionExtras | undefined,
): string | undefined {
  const base = wikiStructuralNoDataDetail(kind);
  if (base === undefined || extras === undefined) return base;
  if (wikiExtrasRootSections(ctx, kind, extras) !== undefined) return undefined;
  const reason =
    kind === "business_flow"
      ? extras.noData?.business_flow
      : kind === "onboarding"
        ? extras.noData?.onboarding
        : extras.noData?.timeline;
  return reason ?? base;
}

/** Politika sayfası planı (kanonik sıra: kural kimliği). */
export interface WikiPolicyPlanEntry {
  readonly rule: WikiPolicyRuleExtra;
  readonly pageId: string;
  readonly parentId: string;
  readonly slug: string;
  readonly route: string;
}

/** Deterministic tie-break between rules whose sanitised ids are equal. */
function ruleTieBreakKey(rule: WikiPolicyRuleExtra): string {
  return canonicalJson([
    rule.ruleType,
    rule.severity,
    rule.description ?? null,
    rule.scope ?? null,
    rule.from ?? null,
    rule.to ?? null,
    [...rule.edgeKinds],
  ]);
}

export function planWikiPolicyPages(
  workspaceId: string,
  extras: WikiProjectionExtras | undefined,
): readonly WikiPolicyPlanEntry[] {
  const rules = extras?.policies?.rules ?? [];
  if (rules.length === 0) return [];
  const category = WIKI_ROOT_CATEGORIES.find((entry) => entry.key === POLICY_CATEGORY_KEY);
  if (category === undefined) return [];
  const parentId = wikiRootPageIdFor(workspaceId, category.key, category.kind);
  const bySlug = new Map<string, number>();
  for (const rule of rules) {
    const slug = wikiSlugify(rule.id);
    bySlug.set(slug, (bySlug.get(slug) ?? 0) + 1);
  }
  // Slugs (and so routes) must be unique too. A rule whose slug base is its
  // own keeps `policy-<base>`; those slugs are reserved up front so that no
  // suffixed slug of a colliding group can take one (rule ids "x", "x " and
  // "x-1": the two "x" rules must not end up on the natural slug of "x-1").
  // Colliding groups take the next free `policy-<base>-<n>` in the canonical
  // order below, so the result does not depend on the input order.
  const usedSlugs = new Set<string>();
  for (const [base, count] of bySlug) {
    if (count === 1) usedSlugs.add(`policy-${base}`);
  }
  const lastSuffix = new Map<string, number>();
  // Rule ids are sanitised (whitespace collapsed, cut at 120 characters) BEFORE
  // they reach this planner, so two distinct raw ids can collide. The first rule
  // of an id keeps the original node key (stable ids); later ones get an
  // ordinal under a separate key prefix, so no real id can reproduce it. Ties
  // are broken by the rule's canonical JSON, independent of the input order.
  const ordinals = new Map<string, number>();
  return [...rules]
    .sort((a, b) => byString(a.id, b.id) || byString(ruleTieBreakKey(a), ruleTieBreakKey(b)))
    .map((rule) => {
      const base = wikiSlugify(rule.id);
      let slug = `policy-${base}`;
      if ((bySlug.get(base) ?? 0) > 1) {
        let suffix = lastSuffix.get(base) ?? 0;
        do {
          suffix += 1;
          slug = `policy-${base}-${String(suffix)}`;
        } while (usedSlugs.has(slug));
        lastSuffix.set(base, suffix);
        usedSlugs.add(slug);
      }
      const ordinal = (ordinals.get(rule.id) ?? 0) + 1;
      ordinals.set(rule.id, ordinal);
      const nodeKey =
        ordinal === 1
          ? `policy-rule:${rule.id}`
          : `policy-rule-duplicate:${canonicalJson([rule.id, ordinal])}`;
      return {
        rule,
        pageId: wikiChildPageId(workspaceId, "policy", nodeKey),
        parentId,
        slug,
        route: `/wiki/${category.slug}/${slug}`,
      };
    });
}

export function buildWikiPolicyPageSections(
  rule: WikiPolicyRuleExtra,
  sourcePath: string,
): WikiSectionDraft[] {
  const lines = [
    `- Rule: ${rule.id}`,
    `- Type: ${rule.ruleType}`,
    `- Severity: ${rule.severity}`,
    ...(rule.description === undefined ? [] : [`- Description: ${rule.description}`]),
    ...(rule.scope === undefined ? [] : [`- Scope: ${rule.scope}`]),
    ...(rule.from === undefined ? [] : [`- From: ${rule.from}`]),
    ...(rule.to === undefined ? [] : [`- To: ${rule.to}`]),
    ...(rule.edgeKinds.length === 0 ? [] : [`- Edge kinds: ${rule.edgeKinds.join(", ")}`]),
    `- Source: ${sourcePath}`,
  ];
  return [draft("definition", "ok", lines.join("\n"))];
}
