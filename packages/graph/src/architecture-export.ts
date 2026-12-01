import { z } from "zod";

import {
  canonicalJson,
  type SnapshotGraph,
} from "@causoryn/domain";

import type { ArchitectureAnnotations } from "./architecture-annotations.js";
import {
  computeArchitectureLayout,
  moduleAnchorId,
  renderArchitectureSvg,
} from "./architecture-layout.js";
import type { ArchitectureProjectionOptions } from "./architecture-projection.js";
import {
  escapeHtml,
  escapeJsonForScriptIsland,
  prepareArchitecture,
  renderArchitectureMermaidFromPrepared,
  safeHtmlText,
  type PreparedArchitecture,
} from "./architecture-export-markdown.js";
import {
  ARCHITECTURE_ZERO_JS_CSP,
  PORTAL_BASE_CSS,
} from "./architecture-export-portal-css.js";
import {
  ARCHITECTURE_INTERACTIVE_CSP,
  INTERACTIVE_PORTAL_JS,
} from "./architecture-export-portal-script.js";
import {
  renderEntrypointsAndContractsHtml,
  renderFlowsAndTourHtml,
  renderHeroSection,
  renderLegendHtml,
  renderMermaidAndMetaHtml,
  renderModuleCardsHtml,
  renderRisksAndDecisionsHtml,
} from "./architecture-export-html-sections.js";

export {
  prepareArchitecture,
  renderArchitectureMermaidFromPrepared,
  serializeArchitectureJson,
  serializeArchitectureJsonFromPrepared,
  serializeArchitectureMarkdown,
  serializeArchitectureMarkdownFromPrepared,
  serializeArchitectureMermaid,
} from "./architecture-export-markdown.js";
export { ARCHITECTURE_ZERO_JS_CSP } from "./architecture-export-portal-css.js";
export { ARCHITECTURE_INTERACTIVE_CSP } from "./architecture-export-portal-script.js";

export const EXPORT_DOCUMENTATION_VIEWS = [
  "architecture",
  "interactive",
  "full",
] as const;

export type ExportDocumentationView = (typeof EXPORT_DOCUMENTATION_VIEWS)[number];
export const exportDocumentationViewSchema = z.enum(EXPORT_DOCUMENTATION_VIEWS);

/* ------------------------------------------------------------------ */
/* Zero-JS Strict-CSP Offline Architecture Portal (Default HTML)       */
/* ------------------------------------------------------------------ */

export function serializeArchitectureHtmlFromPrepared(prepared: PreparedArchitecture): string {
  const { projection, annotations } = prepared;
  const layout = computeArchitectureLayout(projection, annotations);
  const svg = renderArchitectureSvg(projection, layout, {
    interactive: false,
    ...(annotations === undefined ? {} : { annotations }),
  });
  const mermaidText = renderArchitectureMermaidFromPrepared(prepared);
  const anchorByModId = new Map<string, string>(
    projection.modules.map((m, i) => [m.id, moduleAnchorId(i)]),
  );
  const pageTitle = safeHtmlText(
    annotations?.title ?? `Causoryn Architecture — ${projection.meta.workspaceId}`,
    false,
  );

  return [
    "<!DOCTYPE html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${ARCHITECTURE_ZERO_JS_CSP}">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${pageTitle}</title>`,
    "<style>",
    PORTAL_BASE_CSS,
    "</style>",
    "</head>",
    "<body>",
    '<input type="checkbox" id="theme-light" class="sr-only">',
    '<input type="radio" name="arch-tab" id="tab-map" class="sr-only" checked>',
    '<input type="radio" name="arch-tab" id="tab-flows" class="sr-only">',
    '<input type="radio" name="arch-tab" id="tab-modules" class="sr-only">',
    '<input type="radio" name="arch-tab" id="tab-risks" class="sr-only">',
    '<input type="radio" name="arch-tab" id="tab-mermaid" class="sr-only">',
    '<input type="radio" name="arch-zoom" id="zoom-fit" class="sr-only" checked>',
    '<input type="radio" name="arch-zoom" id="zoom-75" class="sr-only">',
    '<input type="radio" name="arch-zoom" id="zoom-100" class="sr-only">',
    '<input type="radio" name="arch-zoom" id="zoom-130" class="sr-only">',
    '<div class="portal-shell"><div class="portal-inner">',
    renderHeroSection(prepared, false),
    '<nav class="tab-bar" aria-label="Architecture Views">',
    '<label for="tab-map" class="tab-lbl">Architecture Map</label>',
    '<label for="tab-flows" class="tab-lbl">Flows &amp; Guided Tour</label>',
    '<label for="tab-modules" class="tab-lbl">Entrypoints &amp; Contracts</label>',
    '<label for="tab-risks" class="tab-lbl">Risks, Cycles &amp; Decisions</label>',
    '<label for="tab-mermaid" class="tab-lbl">Mermaid &amp; Metadata</label>',
    "</nav>",
    '<main>',
    '<div id="panel-map" class="tab-panel">',
    '<div class="toolbar">',
    renderLegendHtml(),
    '<div class="zoom-group" aria-label="Zoom presets">',
    '<span class="muted" style="font-size:0.76rem">Zoom:</span>',
    '<label for="zoom-fit" class="zoom-lbl">Fit</label>',
    '<label for="zoom-75" class="zoom-lbl">75%</label>',
    '<label for="zoom-100" class="zoom-lbl">100%</label>',
    '<label for="zoom-130" class="zoom-lbl">130%</label>',
    "</div>",
    "</div>",
    `<div class="canvas-wrap">${svg}</div>`,
    `<section class="section-card"><h2>Module Inspector &amp; Evidence (${String(projection.modules.length)} modules — click any box above to jump)</h2>`,
    renderModuleCardsHtml(prepared, false, anchorByModId),
    "</section>",
    "</div>",
    `<div id="panel-flows" class="tab-panel">${renderFlowsAndTourHtml(prepared, false)}</div>`,
    `<div id="panel-modules" class="tab-panel">${renderEntrypointsAndContractsHtml(prepared, false)}</div>`,
    `<div id="panel-risks" class="tab-panel">${renderRisksAndDecisionsHtml(prepared, false)}</div>`,
    `<div id="panel-mermaid" class="tab-panel">${renderMermaidAndMetaHtml(prepared, mermaidText, false)}</div>`,
    "</main>",
    "</div></div>",
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

export function serializeArchitectureHtml(
  snapshot: SnapshotGraph,
  options?: ArchitectureProjectionOptions,
  annotations?: ArchitectureAnnotations,
): string {
  return serializeArchitectureHtmlFromPrepared(prepareArchitecture(snapshot, options, annotations));
}

/* ------------------------------------------------------------------ */
/* Interactive Offline Architecture Portal (E6+ Opt-In)                */
/* ------------------------------------------------------------------ */

export function serializeInteractiveArchitectureHtmlFromPrepared(
  prepared: PreparedArchitecture,
): string {
  const { projection, annotations, evidenceCatalog } = prepared;
  const layout = computeArchitectureLayout(projection, annotations);
  const svg = renderArchitectureSvg(projection, layout, {
    interactive: true,
    ...(annotations === undefined ? {} : { annotations }),
  });
  const mermaidText = renderArchitectureMermaidFromPrepared(prepared);
  const pageTitle = safeHtmlText(
    annotations?.title ?? `Causoryn Interactive Architecture — ${projection.meta.workspaceId}`,
    true,
  );

  const langOptions = [
    '<option value="">All languages</option>',
    ...projection.summary.languages.map(
      (l) => `<option value="${escapeHtml(l.language)}">${escapeHtml(l.language)} (${String(l.fileCount)})</option>`,
    ),
  ].join("");

  const dataIsland = escapeJsonForScriptIsland(
    canonicalJson({
      meta: projection.meta,
      modules: projection.modules,
      edges: projection.edges,
      cycles: projection.cycles,
      evidence: evidenceCatalog,
      ...(annotations === undefined ? {} : { annotations }),
    } as never),
  );

  return [
    "<!DOCTYPE html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${ARCHITECTURE_INTERACTIVE_CSP}">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${pageTitle}</title>`,
    "<style>",
    PORTAL_BASE_CSS,
    "</style>",
    "</head>",
    "<body>",
    '<input type="checkbox" id="theme-light" class="sr-only">',
    '<input type="radio" name="arch-tab" id="tab-map" class="sr-only" checked>',
    '<input type="radio" name="arch-tab" id="tab-flows" class="sr-only">',
    '<input type="radio" name="arch-tab" id="tab-modules" class="sr-only">',
    '<input type="radio" name="arch-tab" id="tab-risks" class="sr-only">',
    '<input type="radio" name="arch-tab" id="tab-mermaid" class="sr-only">',
    '<div class="portal-shell"><div class="portal-inner">',
    renderHeroSection(prepared, true),
    '<nav class="tab-bar" aria-label="Architecture Views">',
    '<label for="tab-map" class="tab-lbl">Interactive Architecture Map</label>',
    '<label for="tab-flows" class="tab-lbl">Flows &amp; Guided Tour</label>',
    '<label for="tab-modules" class="tab-lbl">Entrypoints &amp; Contracts</label>',
    '<label for="tab-risks" class="tab-lbl">Risks, Cycles &amp; Decisions</label>',
    '<label for="tab-mermaid" class="tab-lbl">Mermaid &amp; Metadata</label>',
    "</nav>",
    "<main>",
    '<div id="panel-map" class="tab-panel">',
    '<div class="toolbar">',
    '<div class="filter-bar">',
    '<input type="search" id="causoryn-search" class="search-input" placeholder="Search modules, symbols, summaries…">',
    `<select id="causoryn-lang-filter" class="filter-select" aria-label="Filter language">${langOptions}</select>`,
    '<label class="ctrl-btn"><input type="checkbox" id="causoryn-cycle-only"> Cycles only</label>',
    '<label class="ctrl-btn"><input type="checkbox" id="causoryn-hide-tests"> Hide tests</label>',
    "</div>",
    '<div class="zoom-group">',
    '<button type="button" id="causoryn-zoom-out" class="ctrl-btn">−</button>',
    '<button type="button" id="causoryn-zoom-fit" class="ctrl-btn">Fit</button>',
    '<button type="button" id="causoryn-zoom-in" class="ctrl-btn">+</button>',
    "</div>",
    "</div>",
    '<div class="inter-grid">',
    '<div>',
    `<div id="causoryn-stage" class="canvas-wrap canvas-stage"><div id="causoryn-stage-inner" class="stage-inner">${svg}</div></div>`,
    `<div style="margin-top:8px">${renderLegendHtml()}</div>`,
    "</div>",
    '<aside id="causoryn-inspector" class="inspector-pane" aria-label="Architecture Inspector">',
    "<h2>Inspector</h2>",
    '<p class="muted">Click any module card or dependency edge on the diagram to inspect its Host-LLM summary, key symbols, 1-hop neighborhood, and source-span Evidence provenance.</p>',
    "</aside>",
    "</div>",
    "</div>",
    `<div id="panel-flows" class="tab-panel">${renderFlowsAndTourHtml(prepared, true)}</div>`,
    `<div id="panel-modules" class="tab-panel">${renderEntrypointsAndContractsHtml(prepared, true)}</div>`,
    `<div id="panel-risks" class="tab-panel">${renderRisksAndDecisionsHtml(prepared, true)}</div>`,
    `<div id="panel-mermaid" class="tab-panel">${renderMermaidAndMetaHtml(prepared, mermaidText, true)}</div>`,
    "</main>",
    "</div></div>",
    `<script type="application/json" id="causoryn-portal-data">${dataIsland}</script>`,
    `<script>${INTERACTIVE_PORTAL_JS}</script>`,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

export function serializeInteractiveArchitectureHtml(
  snapshot: SnapshotGraph,
  options?: ArchitectureProjectionOptions,
  annotations?: ArchitectureAnnotations,
): string {
  return serializeInteractiveArchitectureHtmlFromPrepared(
    prepareArchitecture(snapshot, options, annotations),
  );
}
