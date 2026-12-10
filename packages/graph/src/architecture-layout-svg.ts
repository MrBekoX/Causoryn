import type { Resolution } from "@causoryn/domain";

import type { ValidatedArchitectureAnnotations } from "./architecture-annotations-schema.js";
import type {
  ArchitectureProjection,
  ProjectedModule,
  ProjectedModuleEdge,
} from "./architecture-projection.js";

export interface PositionedModuleNode {
  readonly module: ProjectedModule;
  readonly domainId: string;
  readonly domainName: string;
  readonly anchorId: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly row: number;
  readonly col: number;
}

export interface PositionedModuleEdge {
  readonly edge: ProjectedModuleEdge;
  readonly pathD: string;
  readonly labelX: number;
  readonly labelY: number;
  readonly labelText: string;
  readonly isBackEdge: boolean;
}

export interface LayoutBand {
  readonly index: number;
  readonly title: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface ArchitectureSvgLayout {
  readonly width: number;
  readonly height: number;
  readonly nodes: readonly PositionedModuleNode[];
  readonly edges: readonly PositionedModuleEdge[];
  readonly bands: readonly LayoutBand[];
}

export interface RenderArchitectureSvgOptions {
  readonly interactive: boolean;
  readonly annotations?: ValidatedArchitectureAnnotations;
}

export interface FlowStripStep {
  readonly label: string;
  readonly sublabel: string;
}

const LANGUAGE_ACCENTS: Readonly<Record<string, string>> = {
  typescript: "#3b82f6",
  javascript: "#eab308",
  csharp: "#8b5cf6",
  python: "#10b981",
  go: "#06b6d4",
  rust: "#f97316",
  java: "#0ea5e9",
  kotlin: "#c026d3",
  php: "#4f46e5",
  sql: "#ec4899",
  yaml: "#6366f1",
  json: "#64748b",
  unknown: "#64748b",
};

const RESOLUTION_STROKE: Readonly<Record<Resolution, string>> = {
  verified: "#10b981",
  heuristic: "#f59e0b",
  unresolved: "#64748b",
};

const CYCLE_STROKE = "#ef4444";

export function escapeSvgText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Metin içindeki ham `http(s)://` dizgilerini HTML/SVG entity ile zararsızlaştırır. */
export function defangHttpUrls(escapedText: string): string {
  return escapedText.replace(/(https?):\/\//gi, "$1&#58;//");
}

function truncateText(text: string, maxLen: number): string {
  const flat = text.replace(/[\r\n\t]+/g, " ").trim();
  return flat.length <= maxLen ? flat : `${flat.slice(0, maxLen - 1)}…`;
}

/** Deterministik, güvenli HTML fragment kimliği (`#mod-0`, `#mod-1`...). */
export function moduleAnchorId(index: number): string {
  return `mod-card-${String(index)}`;
}

export function renderArchitectureSvg(
  projection: ArchitectureProjection,
  layout: ArchitectureSvgLayout,
  options: RenderArchitectureSvgOptions,
): string {
  const safeText = (raw: string): string =>
    options.interactive ? escapeSvgText(raw) : defangHttpUrls(escapeSvgText(raw));

  const noteByModId = new Map<string, string>();
  if (options.annotations !== undefined) {
    for (const note of options.annotations.moduleNotes) {
      noteByModId.set(note.moduleId, note.responsibility ?? note.summary);
    }
  }

  const parts: string[] = [];
  parts.push(
    `<svg id="causoryn-arch-svg" class="arch-svg" viewBox="0 0 ${String(layout.width)} ${String(layout.height)}"` +
      ` width="${String(layout.width)}" height="${String(layout.height)}" role="img" aria-label="Causoryn Architecture Map">`,
  );

  // Arrow markers
  parts.push("<defs>");
  for (const res of ["verified", "heuristic", "unresolved"] as const) {
    parts.push(
      `<marker id="arr-${res}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto">` +
        `<path d="M 0 0 L 10 5 L 0 10 z" fill="${RESOLUTION_STROKE[res]}"></path></marker>`,
    );
  }
  parts.push(
    `<marker id="arr-cycle" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto">` +
      `<path d="M 0 0 L 10 5 L 0 10 z" fill="${CYCLE_STROKE}"></path></marker>`,
  );
  parts.push("</defs>");

  if (layout.nodes.length === 0) {
    parts.push(
      `<text x="${String(Math.round(layout.width / 2))}" y="95" text-anchor="middle" class="svg-empty">No internal modules in current snapshot/scope.</text>`,
    );
    parts.push("</svg>");
    return parts.join("\n");
  }

  // Layer swimlane bands
  parts.push('<g class="arch-bands">');
  for (const band of layout.bands) {
    parts.push(
      `<g class="arch-band" data-band="${String(band.index)}">` +
        `<rect x="${String(band.x)}" y="${String(band.y)}" width="${String(band.width)}" height="${String(band.height)}" rx="14" class="band-rect"></rect>` +
        `<text x="${String(band.x + 16)}" y="${String(band.y + 22)}" class="band-title">${safeText(band.title)}</text>` +
        `</g>`,
    );
  }
  parts.push("</g>");

  // Edges (drawn below cards)
  const modLabelById = new Map(projection.modules.map((m) => [m.id, m.label]));
  parts.push('<g class="arch-edges">');
  for (const pe of layout.edges) {
    const e = pe.edge;
    const stroke = e.isCycle ? CYCLE_STROKE : RESOLUTION_STROKE[e.resolution];
    const dash = e.isCycle
      ? ' stroke-dasharray="6 4"'
      : e.resolution === "heuristic"
        ? ' stroke-dasharray="7 4"'
        : e.resolution === "unresolved"
          ? ' stroke-dasharray="2 4"'
          : "";
    const marker = e.isCycle ? "arr-cycle" : `arr-${e.resolution}`;
    const strokeWidth = e.weight >= 20 ? "2.6" : e.weight >= 5 ? "2.0" : "1.5";
    const kindsText = e.kinds.map((k) => `${k.kind}:${String(k.count)}`).join(", ");
    const resText = `${String(e.resolutionCounts.verified)}v/${String(e.resolutionCounts.heuristic)}h/${String(e.resolutionCounts.unresolved)}u`;
    const tooltip = `${modLabelById.get(e.from) ?? e.from} → ${modLabelById.get(e.to) ?? e.to} (${String(e.weight)} edges: ${kindsText}; ${resText}${e.isCycle ? "; CYCLE" : ""})`;
    const classes = `arch-edge res-${e.resolution}${e.isCycle ? " edge-cycle" : ""}`;

    parts.push(
      `<g class="${classes}" data-edge-id="${safeText(e.id)}" data-from="${safeText(e.from)}" data-to="${safeText(e.to)}" data-resolution="${e.resolution}" data-cycle="${e.isCycle ? "true" : "false"}" data-evidence-ids="${safeText(e.evidenceIds.join(","))}" tabindex="0" role="button" aria-label="${safeText(tooltip)}">` +
        `<title>${safeText(tooltip)}</title>` +
        `<path class="edge-hit" d="${pe.pathD}" fill="none"></path>` +
        `<path class="edge-path" d="${pe.pathD}" fill="none" stroke="${stroke}" stroke-width="${strokeWidth}"${dash} marker-end="url(#${marker})"></path>` +
        `<rect class="edge-pill" x="${String(pe.labelX - 18)}" y="${String(pe.labelY - 10)}" width="36" height="18" rx="9"></rect>` +
        `<text class="edge-label" x="${String(pe.labelX)}" y="${String(pe.labelY + 3)}" text-anchor="middle">${safeText(truncateText(pe.labelText, 8))}</text>` +
        `</g>`,
    );
  }
  parts.push("</g>");

  // Module cards
  const cycleModSet = new Set(projection.cycles.flatMap((c) => c.moduleIds));
  parts.push('<g class="arch-nodes">');
  for (const pn of layout.nodes) {
    const m = pn.module;
    const accent = Object.hasOwn(LANGUAGE_ACCENTS, m.primaryLanguage)
      ? (LANGUAGE_ACCENTS[m.primaryLanguage] ?? "#64748b")
      : "#64748b";
    const isCycle = cycleModSet.has(m.id);
    const hasNote = noteByModId.has(m.id);
    const titleStr = truncateText(m.label, 28);
    const subParts: string[] = [
      `${String(m.counts.files)}f`,
      `${String(m.counts.totalSymbols)}sym`,
    ];
    if (m.counts.endpoints > 0) subParts.push(`${String(m.counts.endpoints)}ep`);
    subParts.push(m.primaryLanguage);
    const metaLine = subParts.join(" · ");
    const extraLine = truncateText(
      noteByModId.get(m.id) ?? `${pn.domainName} · in:${String(m.fanIn)} out:${String(m.fanOut)}`,
      34,
    );
    const tooltip = `${m.label} (${m.path}) — ${String(m.counts.files)} files, ${String(m.counts.totalSymbols)} symbols, ${String(m.counts.endpoints)} endpoints, fanIn=${String(m.fanIn)}, fanOut=${String(m.fanOut)}${isCycle ? " [CYCLE]" : ""}`;

    const badgeText = isCycle ? "CYCLE" : m.isTest ? "TEST" : hasNote ? "NOTES" : "";
    const badgeColor = isCycle ? CYCLE_STROKE : m.isTest ? "#64748b" : "#3b82f6";

    const cardInner =
      `<title>${safeText(tooltip)}</title>` +
      `<rect class="node-card" x="${String(pn.x)}" y="${String(pn.y)}" width="${String(pn.width)}" height="${String(pn.height)}" rx="10"></rect>` +
      `<rect x="${String(pn.x)}" y="${String(pn.y)}" width="${String(pn.width)}" height="5" rx="3" fill="${accent}"></rect>` +
      `<text class="node-title" x="${String(pn.x + 12)}" y="${String(pn.y + 28)}">${safeText(titleStr)}</text>` +
      `<text class="node-meta" x="${String(pn.x + 12)}" y="${String(pn.y + 49)}">${safeText(metaLine)}</text>` +
      `<text class="node-sub" x="${String(pn.x + 12)}" y="${String(pn.y + 70)}">${safeText(extraLine)}</text>` +
      (badgeText.length > 0
        ? `<rect x="${String(pn.x + pn.width - 54)}" y="${String(pn.y + 12)}" width="44" height="16" rx="8" fill="${badgeColor}" opacity="0.18"></rect>` +
          `<text class="node-badge" x="${String(pn.x + pn.width - 32)}" y="${String(pn.y + 23)}" text-anchor="middle" fill="${badgeColor}">${badgeText}</text>`
        : "");

    const gOpen =
      `<g class="arch-node${isCycle ? " node-cycle" : ""}${m.isTest ? " node-test" : ""}"` +
      ` data-module-id="${safeText(m.id)}" data-group="${safeText(pn.domainName)}"` +
      ` data-language="${safeText(m.primaryLanguage)}" data-layer="${String(m.layer)}"` +
      ` data-test="${m.isTest ? "true" : "false"}" data-cycle="${isCycle ? "true" : "false"}"` +
      ` data-evidence-ids="${safeText(m.evidenceIds.join(","))}" tabindex="0" role="button"` +
      ` aria-label="${safeText(tooltip)}">`;

    if (options.interactive) {
      parts.push(`${gOpen}${cardInner}</g>`);
    } else {
      parts.push(`${gOpen}<a href="#${pn.anchorId}" class="svg-node-link">${cardInner}</a></g>`);
    }
  }
  parts.push("</g>");
  parts.push("</svg>");
  return parts.join("\n");
}

/** Kritik akış veya Host-LLM iş akışı için kompakt yatay inline SVG akış şeridi. */
export function renderFlowStripSvg(
  steps: readonly FlowStripStep[],
  interactive: boolean,
): string {
  if (steps.length === 0) return "";
  const safeText = (raw: string): string =>
    interactive ? escapeSvgText(raw) : defangHttpUrls(escapeSvgText(raw));

  const boxW = 186;
  const boxH = 56;
  const gap = 36;
  const pad = 12;
  const width = pad * 2 + steps.length * boxW + Math.max(0, steps.length - 1) * gap;
  const height = pad * 2 + boxH;

  const out: string[] = [
    `<svg class="flow-svg" viewBox="0 0 ${String(width)} ${String(height)}" width="${String(width)}" height="${String(height)}" role="img" aria-label="Execution Flow">`,
  ];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step === undefined) continue;
    const x = pad + i * (boxW + gap);
    const y = pad;
    out.push(
      `<g class="flow-step">` +
        `<rect class="flow-box" x="${String(x)}" y="${String(y)}" width="${String(boxW)}" height="${String(boxH)}" rx="8"></rect>` +
        `<text class="flow-step-title" x="${String(x + 10)}" y="${String(y + 23)}">${safeText(truncateText(step.label, 22))}</text>` +
        `<text class="flow-step-sub" x="${String(x + 10)}" y="${String(y + 42)}">${safeText(truncateText(step.sublabel, 26))}</text>` +
        `</g>`,
    );
    if (i < steps.length - 1) {
      const x1 = x + boxW;
      const x2 = x + boxW + gap - 4;
      const ym = y + Math.round(boxH / 2);
      out.push(
        `<line class="flow-arrow" x1="${String(x1)}" y1="${String(ym)}" x2="${String(x2)}" y2="${String(ym)}"></line>` +
          `<polygon class="flow-arrow-head" points="${String(x2)},${String(ym - 5)} ${String(x2 + 6)},${String(ym)} ${String(x2)},${String(ym + 5)}"></polygon>`,
      );
    }
  }
  out.push("</svg>");
  return out.join("");
}
