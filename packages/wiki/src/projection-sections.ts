import {
  canonicalJson,
  isLayerEdge,
  withoutDerivedLayer,
  type GraphEdge,
  type GraphNode,
} from "@causoryn/domain";

import { wikiExtrasRootSections } from "./extras-sections.js";
import type { WikiProjectionExtras } from "./extras.js";
import {
  byString,
  CONTRACT_NODE_KINDS,
  draft,
  edgesFrom,
  edgesOfKind,
  edgesTo,
  emptyDraft,
  evidenceRefsForEdges,
  nodeDisplayName,
  resolutionLabel,
  sortedNodesOfKind,
  statusForEdges,
  type WikiBuildContext,
  type WikiSectionDraft,
} from "./projection-context.js";
import type { WikiPageKind } from "./schema.js";

/* ---------------------------------------------------------------------------
 * Kök kategori bölüm şablonları (sabit — WIKI_TEMPLATE_VERSION ile
 * sürümlenir; TŞ §16A.7 "generated Markdown şablonları sabit sürümlenir").
 * ------------------------------------------------------------------------- */

export function buildWikiRootCategorySections(
  ctx: WikiBuildContext,
  categoryKind: WikiPageKind,
  extras?: WikiProjectionExtras,
): WikiSectionDraft[] {
  const fromExtras = wikiExtrasRootSections(ctx, categoryKind, extras);
  if (categoryKind === "contract") {
    return [buildContractsList(ctx), ...(fromExtras ?? [])];
  }
  if (fromExtras !== undefined) return fromExtras;
  switch (categoryKind) {
    case "overview": {
      const summary = buildOverviewSummary(ctx);
      const languages = buildOverviewLanguages(ctx);
      return [summary, languages];
    }
    case "architecture":
      return [buildArchitectureLayers(ctx)];
    case "project":
      return [buildModulesList(ctx)];
    case "api":
      return [buildEndpointsList(ctx)];
    case "business_flow":
      return [emptyDraft("flows")];
    case "event":
      return [buildEventsList(ctx)];
    case "data":
      return [buildSchemasList(ctx)];
    case "test":
      return [buildTestsList(ctx), emptyDraft("coverage-gaps")];
    case "timeline":
      return [emptyDraft("commits")];
    case "onboarding":
      return [emptyDraft("path")];
    case "coverage":
      return [buildUnresolvedReport(ctx)];
    default:
      return [emptyDraft("summary")];
  }
}

function buildOverviewSummary(ctx: WikiBuildContext): WikiSectionDraft {
  const workspaceNodes = sortedNodesOfKind(ctx.graph, ["Workspace", "Repository"]);
  const projectNodes = sortedNodesOfKind(ctx.graph, ["Project"]);
  if (workspaceNodes.length === 0 && projectNodes.length === 0) {
    return emptyDraft("summary");
  }
  // The headline counts the graph as the analyzers produced it: the derived Package/Module layer
  // (its nodes, edges and records) is left out, so the line reads the same with and without it.
  const analyzed = withoutDerivedLayer(ctx.graph);
  const lines = [
    ...workspaceNodes.map((node) => `- Workspace: ${node.qualifiedName}`),
    ...projectNodes.map((node) => `- Project: ${node.qualifiedName}`),
    `- Graph: ${analyzed.nodes.length} node, ${analyzed.edges.length} edge, ${analyzed.evidence.length} evidence`,
  ];
  return draft("summary", "ok", lines.join("\n"));
}

function buildOverviewLanguages(ctx: WikiBuildContext): WikiSectionDraft {
  const counts = new Map<string, number>();
  for (const node of ctx.graph.nodes) {
    if (node.language === undefined) continue;
    counts.set(node.language, (counts.get(node.language) ?? 0) + 1);
  }
  if (counts.size === 0) return emptyDraft("languages");
  const lines = [...counts.entries()]
    .sort((a, b) => byString(a[0], b[0]))
    .map(([language, count]) => `- ${language}: ${count} node`);
  return draft("languages", "ok", lines.join("\n"));
}

/** L0–L4 katman sayımı — TŞ §16 harita hiyerarşisi. */
const LAYER_KINDS: readonly { readonly level: number; readonly kinds: readonly string[] }[] = [
  { level: 0, kinds: ["Repository", "Workspace"] },
  { level: 1, kinds: ["Project", "Module", "Package"] },
  { level: 2, kinds: ["Class", "Interface", "Type"] },
  { level: 3, kinds: ["Method", "Function", "Endpoint", "Handler"] },
  {
    level: 4,
    kinds: ["ApiContract", "EventContract", "SchemaContract", "ContractVersion"],
  },
];

function buildArchitectureLayers(ctx: WikiBuildContext): WikiSectionDraft {
  const lines: string[] = [];
  for (const layer of LAYER_KINDS) {
    const counts = new Map<string, number>();
    for (const node of ctx.graph.nodes) {
      if (!layer.kinds.includes(node.kind)) continue;
      counts.set(node.kind, (counts.get(node.kind) ?? 0) + 1);
    }
    if (counts.size === 0) continue;
    const parts = [...counts.entries()]
      .sort((a, b) => byString(a[0], b[0]))
      .map(([kind, count]) => `${count} ${kind.toLowerCase()}`);
    lines.push(`- L${layer.level}: ${parts.join(", ")}`);
  }
  if (lines.length === 0) return emptyDraft("layers");
  return draft("layers", "ok", lines.join("\n"));
}

function buildModulesList(ctx: WikiBuildContext): WikiSectionDraft {
  const modules = sortedNodesOfKind(ctx.graph, ["Module"]);
  if (modules.length === 0) return emptyDraft("modules");
  const lines = modules.map(
    (node) =>
      `- ${node.qualifiedName}${node.location === undefined ? "" : ` (${node.location.relativePath})`}`,
  );
  return draft("modules", "ok", lines.join("\n"));
}

function buildEndpointsList(ctx: WikiBuildContext): WikiSectionDraft {
  const endpoints = sortedNodesOfKind(ctx.graph, ["Endpoint"]);
  if (endpoints.length === 0) return emptyDraft("endpoints");
  const lines = endpoints.map((node) => `- ${node.qualifiedName}`);
  return draft("endpoints", "ok", lines.join("\n"));
}

function buildEventsList(ctx: WikiBuildContext): WikiSectionDraft {
  const events = sortedNodesOfKind(ctx.graph, ["Event", "Topic", "Queue"]);
  if (events.length === 0) return emptyDraft("events");
  const lines = events.map(
    (node) => `- ${node.kind.toLowerCase()} ${node.qualifiedName}`,
  );
  return draft("events", "ok", lines.join("\n"));
}

function buildSchemasList(ctx: WikiBuildContext): WikiSectionDraft {
  const counts = new Map<string, number>();
  for (const kind of ["Database", "Table", "Column"]) {
    const count = ctx.graph.nodes.filter((node) => node.kind === kind).length;
    if (count > 0) counts.set(kind, count);
  }
  if (counts.size === 0) return emptyDraft("schemas");
  const lines = [...counts.entries()]
    .sort((a, b) => byString(a[0], b[0]))
    .map(([kind, count]) => `- ${kind}: ${count}`);
  return draft("schemas", "ok", lines.join("\n"));
}

function buildContractsList(ctx: WikiBuildContext): WikiSectionDraft {
  const contracts = sortedNodesOfKind(ctx.graph, CONTRACT_NODE_KINDS);
  if (contracts.length === 0) return emptyDraft("contracts");
  const lines = contracts.map(
    (node) => `- ${node.kind} ${node.qualifiedName}`,
  );
  return draft("contracts", "ok", lines.join("\n"));
}

function buildTestsList(ctx: WikiBuildContext): WikiSectionDraft {
  const testNodes = sortedNodesOfKind(ctx.graph, ["Test"]);
  const testEdges = edgesOfKind(ctx, ["TESTS"]);
  if (testNodes.length === 0 && testEdges.length === 0) {
    return emptyDraft("tests");
  }
  const lines = [
    `- Test: ${testNodes.length} test node, ${testEdges.length} TESTS edge`,
  ];
  return draft("tests", "ok", lines.join("\n"));
}

function buildUnresolvedReport(ctx: WikiBuildContext): WikiSectionDraft {
  // An edge of the derived Package/Module layer is structure, not something an analyzer failed to
  // resolve: the file-level edges it folds are listed here already.
  const unresolvedEdges = ctx.graph.edges
    .filter((edge) => edge.resolution === "unresolved" && !isLayerEdge(edge, ctx.nodesById))
    .sort((a, b) => byString(a.id, b.id));
  const unknownExternals = sortedNodesOfKind(ctx.graph, ["UnknownExternal"]);
  if (unresolvedEdges.length === 0 && unknownExternals.length === 0) {
    return emptyDraft("unresolved");
  }
  const lines = unresolvedEdges.map(
    (edge) =>
      `- ${edge.kind} ${nodeDisplayName(ctx, edge.from)} → ${nodeDisplayName(ctx, edge.to)} ${resolutionLabel(edge.resolution)}`,
  );
  lines.push(`- Unresolved edges: ${unresolvedEdges.length}`);
  if (unknownExternals.length > 0) {
    lines.push(`- UnknownExternal: ${unknownExternals.length} node`);
  }
  return draft(
    "unresolved",
    "ok",
    lines.join("\n"),
    evidenceRefsForEdges(ctx, unresolvedEdges),
  );
}

/* ---------------------------------------------------------------------------
 * Alt sayfa bölüm şablonları
 * ------------------------------------------------------------------------- */

export function buildWikiNodePageSections(
  ctx: WikiBuildContext,
  pageKind: WikiPageKind,
  node: GraphNode,
): WikiSectionDraft[] {
  switch (pageKind) {
    case "module": {
      const contains = edgesFrom(ctx, node.id, ["CONTAINS"]);
      const componentLines = contains.map(
        (edge) =>
          `- ${nodeDisplayName(ctx, edge.to)} ${resolutionLabel(edge.resolution)}`,
      );
      const components =
        contains.length === 0
          ? emptyDraft("components")
          : draft(
              "components",
              statusForEdges(contains),
              componentLines.join("\n"),
              evidenceRefsForEdges(ctx, contains),
            );
      const depends = [
        ...edgesFrom(ctx, node.id, ["DEPENDS_ON"]).map(
          (edge) =>
            ({
              edge,
              line: `- DEPENDS_ON → ${nodeDisplayName(ctx, edge.to)} ${resolutionLabel(edge.resolution)}`,
            }) as const,
        ),
        ...edgesTo(ctx, node.id, ["DEPENDS_ON"]).map(
          (edge) =>
            ({
              edge,
              line: `- DEPENDS_ON ← ${nodeDisplayName(ctx, edge.from)} ${resolutionLabel(edge.resolution)}`,
            }) as const,
        ),
      ].sort((a, b) => byString(a.edge.id, b.edge.id));
      const dependencies =
        depends.length === 0
          ? emptyDraft("dependencies")
          : draft(
              "dependencies",
              statusForEdges(depends.map((entry) => entry.edge)),
              depends.map((entry) => entry.line).join("\n"),
              evidenceRefsForEdges(
                ctx,
                depends.map((entry) => entry.edge),
              ),
            );
      return [components, dependencies];
    }
    case "api": {
      const routeLines = [
        `- ${node.qualifiedName}`,
        ...(node.language === undefined
          ? []
          : [`- language: ${node.language}`]),
        ...(node.location === undefined
          ? []
          : [`- source: ${node.location.relativePath}`]),
      ];
      const route = draft("route", "ok", routeLines.join("\n"));
      const routes = edgesFrom(ctx, node.id, ["ROUTES_TO", "HANDLES"]);
      const handler =
        routes.length === 0
          ? emptyDraft("handler")
          : draft(
              "handler",
              statusForEdges(routes),
              routes
                .map(
                  (edge) =>
                    `- → ${nodeDisplayName(ctx, edge.to)} ${resolutionLabel(edge.resolution)}`,
                )
                .join("\n"),
              evidenceRefsForEdges(ctx, routes),
            );
      return [route, handler];
    }
    case "event": {
      const publishes = edgesFrom(ctx, node.id, ["PUBLISHES"]);
      const publisherLines = publishes.map(
        (edge) =>
          `- PUBLISHES → ${nodeDisplayName(ctx, edge.to)} ${resolutionLabel(edge.resolution)}`,
      );
      const publishers =
        publishes.length === 0
          ? emptyDraft("publishers")
          : draft(
              "publishers",
              statusForEdges(publishes),
              publisherLines.join("\n"),
              evidenceRefsForEdges(ctx, publishes),
            );
      const subscribes = edgesTo(ctx, node.id, ["SUBSCRIBES"]);
      const subscriberLines = subscribes.map(
        (edge) =>
          `- SUBSCRIBES ← ${nodeDisplayName(ctx, edge.from)} ${resolutionLabel(edge.resolution)}`,
      );
      const subscribers =
        subscribes.length === 0
          ? emptyDraft("subscribers")
          : draft(
              "subscribers",
              statusForEdges(subscribes),
              subscriberLines.join("\n"),
              evidenceRefsForEdges(ctx, subscribes),
            );
      return [publishers, subscribers];
    }
    case "data": {
      const access = [
        ...edgesTo(ctx, node.id, ["READS", "WRITES"]).map(
          (edge) =>
            ({
              edge,
              line: `- ${edge.kind} ← ${nodeDisplayName(ctx, edge.from)} ${resolutionLabel(edge.resolution)}`,
            }) as const,
        ),
      ].sort((a, b) => byString(a.edge.id, b.edge.id));
      if (access.length === 0) return [emptyDraft("readers-writers")];
      return [
        draft(
          "readers-writers",
          statusForEdges(access.map((entry) => entry.edge)),
          access.map((entry) => entry.line).join("\n"),
          evidenceRefsForEdges(
            ctx,
            access.map((entry) => entry.edge),
          ),
        ),
      ];
    }
    case "component":
      return buildComponentSections(ctx, node);
    case "symbol":
      return buildSymbolSections(ctx, node);
    case "contract": {
      const lines = [`- ${node.kind} ${node.qualifiedName}`];
      const attributeKeys = Object.keys(node.attributes);
      if (attributeKeys.length > 0) {
        lines.push(`- attributes: ${canonicalJson(node.attributes as never)}`);
      }
      return [draft("definition", "ok", lines.join("\n"))];
    }
    default:
      return [emptyDraft("summary")];
  }
}

/* ---------------------------------------------------------------------------
 * component / symbol sayfaları (WP4 / B12): yalnızca graph'tan türer; satır
 * sayıları sabit üst sınırlıdır (taşan kısım sayıyla bildirilir).
 * ------------------------------------------------------------------------- */

const MAX_PAGE_LINES = 50;

function cappedLines(
  entries: readonly { readonly edge: GraphEdge; readonly line: string }[],
): { readonly lines: string[]; readonly edges: GraphEdge[] } {
  const shown = entries.slice(0, MAX_PAGE_LINES);
  const lines = shown.map((entry) => entry.line);
  if (entries.length > shown.length) {
    lines.push(`- ${String(entries.length - shown.length)} more not shown (limit)`);
  }
  return { lines, edges: shown.map((entry) => entry.edge) };
}

function edgeSection(
  ctx: WikiBuildContext,
  sectionKey: string,
  entries: readonly { readonly edge: GraphEdge; readonly line: string }[],
): WikiSectionDraft {
  if (entries.length === 0) return emptyDraft(sectionKey);
  const { lines, edges } = cappedLines(entries);
  return draft(
    sectionKey,
    statusForEdges(edges),
    lines.join("\n"),
    evidenceRefsForEdges(ctx, edges),
  );
}

function buildComponentSections(ctx: WikiBuildContext, node: GraphNode): WikiSectionDraft[] {
  const members = edgesFrom(ctx, node.id, ["CONTAINS", "DECLARES"]).map((edge) => ({
    edge,
    line: `- ${nodeDisplayName(ctx, edge.to)} ${resolutionLabel(edge.resolution)}`,
  }));
  const relationKinds = ["INHERITS", "IMPLEMENTS", "INJECTS", "DEPENDS_ON", "REFERENCES"];
  const relations = [
    ...edgesFrom(ctx, node.id, relationKinds).map((edge) => ({
      edge,
      line: `- ${edge.kind} → ${nodeDisplayName(ctx, edge.to)} ${resolutionLabel(edge.resolution)}`,
    })),
    ...edgesTo(ctx, node.id, relationKinds).map((edge) => ({
      edge,
      line: `- ${edge.kind} ← ${nodeDisplayName(ctx, edge.from)} ${resolutionLabel(edge.resolution)}`,
    })),
  ].sort((a, b) => byString(a.edge.id, b.edge.id));
  return [
    draft("summary", "ok", componentSummaryLines(node).join("\n")),
    edgeSection(ctx, "members", members),
    edgeSection(ctx, "relations", relations),
  ];
}

function componentSummaryLines(node: GraphNode): string[] {
  return [
    `- ${node.kind} ${node.qualifiedName}`,
    ...(node.language === undefined ? [] : [`- language: ${node.language}`]),
    ...(node.location === undefined ? [] : [`- source: ${node.location.relativePath}`]),
  ];
}

function buildSymbolSections(ctx: WikiBuildContext, node: GraphNode): WikiSectionDraft[] {
  const calls = edgesFrom(ctx, node.id, ["CALLS"]).map((edge) => ({
    edge,
    line: `- CALLS → ${nodeDisplayName(ctx, edge.to)} ${resolutionLabel(edge.resolution)}`,
  }));
  const calledBy = edgesTo(ctx, node.id, ["CALLS"]).map((edge) => ({
    edge,
    line: `- CALLS ← ${nodeDisplayName(ctx, edge.from)} ${resolutionLabel(edge.resolution)}`,
  }));
  return [
    draft("summary", "ok", componentSummaryLines(node).join("\n")),
    edgeSection(ctx, "calls", calls),
    edgeSection(ctx, "called-by", calledBy),
  ];
}
