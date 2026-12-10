import { renderFlowStripSvg } from "./architecture-layout.js";
import type {
  ProjectedEvidenceRecord,
  ProjectedModuleEdge,
} from "./architecture-projection.js";
import {
  safeHtmlText,
  type PreparedArchitecture,
} from "./architecture-export-markdown.js";

export function renderHeroSection(
  prepared: PreparedArchitecture,
  interactive: boolean,
): string {
  const { projection, annotations } = prepared;
  const s = projection.summary;
  const safe = (v: string): string => safeHtmlText(v, interactive);
  const title = annotations?.title ?? `Causoryn Architecture — ${projection.meta.workspaceId}`;
  const summary =
    annotations?.executiveSummary ??
    `Deterministic architecture projection across ${String(s.analyzedFiles)} files, ${String(s.moduleCount)} modules, and ${String(s.moduleEdgeCount)} aggregated cross-module dependencies.`;

  const langPills = s.languages
    .slice(0, 6)
    .map((l) => `<span class="pill">${safe(l.language)}: ${String(l.fileCount)} files</span>`)
    .join("");

  return [
    '<header class="hero">',
    '<div class="hero-top">',
    '<div>',
    `<h1>${safe(title)}</h1>`,
    `<p class="hero-sub">${safe(summary)}</p>`,
    '<div class="badge-row">',
    annotations?.architectureStyle === undefined
      ? ""
      : `<span class="pill pill-accent">${safe(annotations.architectureStyle)}</span>`,
    `<span class="pill ${projection.meta.state === "ready" ? "pill-ok" : "pill-warn"}">Snapshot: ${safe(projection.meta.state)}</span>`,
    annotations === undefined
      ? '<span class="pill">Mode: Deterministic Projection</span>'
      : '<span class="pill pill-accent">Host-LLM Annotated &amp; Grounded</span>',
    `<span class="pill">External refs excluded: ${String(projection.externalSummary.nodeCount)}</span>`,
    langPills,
    "</div>",
    "</div>",
    '<label for="theme-light" class="theme-btn">Toggle Light / Dark</label>',
    "</div>",
    '<div class="kpi-grid">',
    `<div class="kpi"><div class="kpi-val">${String(s.moduleCount)}</div><div class="kpi-lbl">Modules</div></div>`,
    `<div class="kpi"><div class="kpi-val">${String(s.moduleEdgeCount)}</div><div class="kpi-lbl">Module Edges</div></div>`,
    `<div class="kpi"><div class="kpi-val">${String(s.analyzedFiles)}</div><div class="kpi-lbl">Analyzed Files</div></div>`,
    `<div class="kpi"><div class="kpi-val">${String(s.entrypointCount)}</div><div class="kpi-lbl">Entrypoints</div></div>`,
    `<div class="kpi"><div class="kpi-val">${String(s.contractCount)}</div><div class="kpi-lbl">Contracts / Data</div></div>`,
    `<div class="kpi"><div class="kpi-val" style="color:${s.cycleCount > 0 ? "var(--danger)" : "var(--ok)"}">${String(s.cycleCount)}</div><div class="kpi-lbl">Circular Deps</div></div>`,
    `<div class="kpi"><div class="kpi-val">${String(s.resolutionCounts.verified)}</div><div class="kpi-lbl">Verified Edges</div></div>`,
    "</div>",
    "</header>",
  ]
    .filter((l) => l.length > 0)
    .join("\n");
}

export function renderLegendHtml(): string {
  return [
    '<div class="legend">',
    '<span><span class="leg-dot" style="background:#10b981"></span>Verified</span>',
    '<span><span class="leg-dot" style="background:#f59e0b"></span>Heuristic</span>',
    '<span><span class="leg-dot" style="background:#64748b"></span>Unresolved</span>',
    '<span><span class="leg-dot" style="background:#ef4444"></span>Cycle (SCC)</span>',
    '<span><span class="leg-dot" style="background:#3b82f6"></span>TS</span>',
    '<span><span class="leg-dot" style="background:#8b5cf6"></span>C#</span>',
    '<span><span class="leg-dot" style="background:#10b981"></span>Python</span>',
    '<span><span class="leg-dot" style="background:#06b6d4"></span>Go</span>',
    '<span><span class="leg-dot" style="background:#f97316"></span>Rust</span>',
    '<span><span class="leg-dot" style="background:#0ea5e9"></span>Java</span>',
    '<span><span class="leg-dot" style="background:#c026d3"></span>Kotlin</span>',
    '<span><span class="leg-dot" style="background:#4f46e5"></span>PHP</span>',
    "</div>",
  ].join("");
}

export function renderModuleCardsHtml(
  prepared: PreparedArchitecture,
  interactive: boolean,
  anchorByModId: ReadonlyMap<string, string>,
): string {
  const { projection, annotations, evidenceCatalog } = prepared;
  const safe = (v: string): string => safeHtmlText(v, interactive);
  const noteByModId = new Map((annotations?.moduleNotes ?? []).map((n) => [n.moduleId, n]));
  const modLabelById = new Map(projection.modules.map((m) => [m.id, m.label]));

  const outByMod = new Map<string, ProjectedModuleEdge[]>();
  const inByMod = new Map<string, ProjectedModuleEdge[]>();
  for (const e of projection.edges) {
    let outs = outByMod.get(e.from);
    if (outs === undefined) {
      outs = [];
      outByMod.set(e.from, outs);
    }
    outs.push(e);
    let ins = inByMod.get(e.to);
    if (ins === undefined) {
      ins = [];
      inByMod.set(e.to, ins);
    }
    ins.push(e);
  }

  const cards: string[] = [];
  for (const m of projection.modules) {
    const anchor = anchorByModId.get(m.id) ?? "mod-card-0";
    const note = noteByModId.get(m.id);
    const outs = outByMod.get(m.id) ?? [];
    const ins = inByMod.get(m.id) ?? [];

    const depsHtml: string[] = [];
    if (outs.length > 0) {
      depsHtml.push(
        `<p><strong>Depends on (${String(outs.length)}):</strong> ` +
          outs
            .map((e) => {
              const targetAnchor = anchorByModId.get(e.to) ?? anchor;
              const targetLbl = modLabelById.get(e.to) ?? e.to;
              return `<a class="jump" href="#${targetAnchor}">${safe(targetLbl)}</a> (×${String(e.weight)})`;
            })
            .join(" · ") +
          "</p>",
      );
    }
    if (ins.length > 0) {
      depsHtml.push(
        `<p><strong>Used by (${String(ins.length)}):</strong> ` +
          ins
            .map((e) => {
              const srcAnchor = anchorByModId.get(e.from) ?? anchor;
              const srcLbl = modLabelById.get(e.from) ?? e.from;
              return `<a class="jump" href="#${srcAnchor}">${safe(srcLbl)}</a> (×${String(e.weight)})`;
            })
            .join(" · ") +
          "</p>",
      );
    }

    const symRows = m.keySymbols
      .slice(0, 8)
      .map((s) => {
        const loc =
          s.relativePath === undefined
            ? ""
            : `${s.relativePath}${s.startLine === undefined ? "" : `:${String(s.startLine)}`}`;
        return `<tr><td>${safe(s.kind)}</td><td class="mono">${safe(s.qualifiedName)}</td><td class="mono muted">${safe(loc)}</td></tr>`;
      })
      .join("");

    const evRows = m.evidenceIds
      .slice(0, 5)
      .map((eid) => (Object.hasOwn(evidenceCatalog, eid) ? evidenceCatalog[eid] : undefined))
      .filter((ev): ev is ProjectedEvidenceRecord => ev !== undefined)
      .map((ev) => {
        const loc =
          ev.span === undefined
            ? ""
            : `${ev.span.relativePath}:${String(ev.span.startLine)}-${String(ev.span.endLine)}`;
        return `<tr><td class="mono">${safe(loc)}</td><td>${safe(ev.analyzerId)}</td><td>${safe(ev.rationale)}</td></tr>`;
      })
      .join("");

    cards.push(
      `<details class="mod-detail" id="${anchor}">` +
        `<summary><span>${safe(m.label)} <span class="muted mono">(${safe(m.primaryLanguage)})</span></span>` +
        `<span class="pill">L${String(m.layer)} · ${String(m.counts.files)}f · ${String(m.fanIn)}↓/${String(m.fanOut)}↑</span></summary>` +
        `<div class="detail-body">` +
        `<p class="mono muted">${safe(m.id)} · ${safe(m.path)}</p>` +
        (note === undefined
          ? ""
          : `<p><strong>Summary:</strong> ${safe(note.summary)}</p>` +
            (note.responsibility === undefined
              ? ""
              : `<p><strong>Responsibility:</strong> ${safe(note.responsibility)}</p>`)) +
        depsHtml.join("") +
        (symRows.length > 0
          ? `<table><thead><tr><th>Kind</th><th>Key Symbol</th><th>Location</th></tr></thead><tbody>${symRows}</tbody></table>`
          : "") +
        (evRows.length > 0
          ? `<p style="margin-top:10px"><strong>Source Evidence (${String(m.evidenceIds.length)}):</strong></p>` +
            `<table><thead><tr><th>Span</th><th>Analyzer</th><th>Rationale</th></tr></thead><tbody>${evRows}</tbody></table>`
          : "") +
        `</div></details>`,
    );
  }

  return `<div class="card-grid">${cards.join("\n")}</div>`;
}

export function renderFlowsAndTourHtml(
  prepared: PreparedArchitecture,
  interactive: boolean,
): string {
  const { projection, annotations } = prepared;
  const safe = (v: string): string => safeHtmlText(v, interactive);
  const renderModuleRef = (modId: string | undefined, fallback: string): string => {
    if (modId === undefined) return safe(fallback);
    if (interactive) {
      return `<button type="button" class="ctrl-btn mono" data-jump-module="${safe(modId)}">${safe(modId)}</button>`;
    }
    return `<span class="pill mono">${safe(modId)}</span>`;
  };
  const sections: string[] = [];

  if (annotations !== undefined && annotations.guidedTour.length > 0) {
    const items = annotations.guidedTour
      .map(
        (stop) =>
          `<li class="step-item">` +
          `<strong>Step ${String(stop.step)}: ${safe(stop.title)}</strong>` +
          (stop.targetModuleId === undefined
            ? ""
            : ` · ${renderModuleRef(stop.targetModuleId, "")}`) +
          `<p style="margin:6px 0 0">${safe(stop.explanation)}</p>` +
          `</li>`,
      )
      .join("\n");
    sections.push(
      `<section class="section-card"><h2>Onboarding Guided Tour (${String(annotations.guidedTour.length)} steps)</h2><ol class="step-list">${items}</ol></section>`,
    );
  }

  if (annotations !== undefined && annotations.flows.length > 0) {
    const flowBlocks = annotations.flows
      .map((flow) => {
        const strip = renderFlowStripSvg(
          flow.steps.map((s) => ({
            label: s.label,
            sublabel: s.moduleId ?? s.nodeId ?? "step",
          })),
          interactive,
        );
        const stepRows = flow.steps
          .map((s, idx) => {
            const target = renderModuleRef(s.moduleId, s.nodeId ?? "");
            return `<tr><td>${String(idx + 1)}</td><td><strong>${safe(s.label)}</strong></td><td>${target}</td><td>${safe(s.explanation)}</td></tr>`;
          })
          .join("");
        return (
          `<div class="section-card">` +
          `<h3>${safe(flow.title)}</h3>` +
          `<p class="muted">${safe(flow.description)}</p>` +
          `<div class="flow-svg-wrap">${strip}</div>` +
          `<table><thead><tr><th>#</th><th>Step</th><th>Module / Node</th><th>Explanation</th></tr></thead><tbody>${stepRows}</tbody></table>` +
          `</div>`
        );
      })
      .join("\n");
    sections.push(`<section class="section-card"><h2>Annotated Business Flows</h2>${flowBlocks}</section>`);
  }

  if (projection.deterministicFlows.length > 0) {
    const detBlocks = projection.deterministicFlows
      .map((flow) => {
        const strip = renderFlowStripSvg(
          [
            { label: flow.entryQualifiedName, sublabel: flow.entryModuleId ?? "Entrypoint" },
            ...flow.steps.map((s) => ({ label: s.qualifiedName, sublabel: `${s.kind} · d${String(s.depth)}` })),
          ],
          interactive,
        );
        return `<div class="step-item"><strong>${safe(flow.entryQualifiedName)}</strong><div class="flow-svg-wrap">${strip}</div></div>`;
      })
      .join("\n");
    sections.push(
      `<section class="section-card"><h2>Deterministic Critical Flows (${String(projection.deterministicFlows.length)})</h2><div class="step-list">${detBlocks}</div></section>`,
    );
  }

  if (sections.length === 0) {
    sections.push(
      '<section class="section-card"><h2>Flows &amp; Guided Tour</h2><p class="muted">No verified entrypoint flows detected in this snapshot. Use the Causoryn architecture-blueprint skill with your host LLM to synthesize grounded business flows and onboarding tours.</p></section>',
    );
  }
  return sections.join("\n");
}

export function renderEntrypointsAndContractsHtml(
  prepared: PreparedArchitecture,
  interactive: boolean,
): string {
  const { projection, annotations } = prepared;
  const safe = (v: string): string => safeHtmlText(v, interactive);
  const out: string[] = [];

  if (annotations !== undefined && annotations.domains.length > 0) {
    const domCards = annotations.domains
      .map(
        (d) =>
          `<div class="step-item"><strong>${safe(d.name)}</strong>${d.layer === undefined ? "" : ` <span class="pill">${safe(d.layer)}</span>`}` +
          `<p style="margin:6px 0">${safe(d.description)}</p>` +
          `<p class="mono muted">${safe(d.moduleIds.join(", "))}</p></div>`,
      )
      .join("\n");
    out.push(`<section class="section-card"><h2>Domains (${String(annotations.domains.length)})</h2><div class="card-grid">${domCards}</div></section>`);
  }

  if (projection.entrypoints.length > 0) {
    const rows = projection.entrypoints
      .map((ep) => {
        const loc =
          ep.relativePath === undefined
            ? ""
            : `${ep.relativePath}${ep.startLine === undefined ? "" : `:${String(ep.startLine)}`}`;
        return `<tr><td>${safe(ep.kind)}</td><td class="mono">${safe(ep.qualifiedName)}</td><td class="mono">${safe(ep.moduleId)}</td><td class="mono muted">${safe(loc)}</td></tr>`;
      })
      .join("");
    out.push(
      `<section class="section-card"><h2>Entrypoints (${String(projection.entrypoints.length)})</h2>` +
        `<table><thead><tr><th>Kind</th><th>Qualified Name</th><th>Module</th><th>Location</th></tr></thead><tbody>${rows}</tbody></table></section>`,
    );
  }

  if (projection.contracts.length > 0) {
    const rows = projection.contracts
      .map((c) => {
        const loc =
          c.relativePath === undefined
            ? ""
            : `${c.relativePath}${c.startLine === undefined ? "" : `:${String(c.startLine)}`}`;
        return `<tr><td>${safe(c.kind)}</td><td class="mono">${safe(c.qualifiedName)}</td><td class="mono">${safe(c.moduleId)}</td><td class="mono muted">${safe(loc)}</td></tr>`;
      })
      .join("");
    out.push(
      `<section class="section-card"><h2>Contracts &amp; Data Boundaries (${String(projection.contracts.length)})</h2>` +
        `<table><thead><tr><th>Kind</th><th>Qualified Name</th><th>Module</th><th>Location</th></tr></thead><tbody>${rows}</tbody></table></section>`,
    );
  }

  if (out.length === 0) {
    out.push(
      '<section class="section-card"><h2>Entrypoints &amp; Contracts</h2><p class="muted">No Endpoint, Handler, Contract, or Database nodes detected in this snapshot.</p></section>',
    );
  }
  return out.join("\n");
}

export function renderRisksAndDecisionsHtml(
  prepared: PreparedArchitecture,
  interactive: boolean,
): string {
  const { projection, annotations } = prepared;
  const safe = (v: string): string => safeHtmlText(v, interactive);
  const out: string[] = [];

  if (projection.cycles.length > 0) {
    const rows = projection.cycles
      .map(
        (c) =>
          `<tr><td class="mono">${safe(c.id)}</td><td>${String(c.edgeCount)}</td><td class="mono">${safe(c.moduleIds.join(" ↔ "))}</td></tr>`,
      )
      .join("");
    out.push(
      `<section class="section-card"><h2>Circular Dependencies (${String(projection.cycles.length)} SCCs)</h2>` +
        `<table><thead><tr><th>Cycle</th><th>Edges</th><th>Participating Modules</th></tr></thead><tbody>${rows}</tbody></table></section>`,
    );
  }

  if (projection.riskHotspots.length > 0) {
    const rows = projection.riskHotspots
      .map(
        (h) =>
          `<tr><td><strong>${safe(h.label)}</strong></td><td><span class="pill ${h.reason === "cycle" ? "pill-danger" : "pill-warn"}">${safe(h.reason)}</span></td><td>${safe(h.detail)}</td></tr>`,
      )
      .join("");
    out.push(
      `<section class="section-card"><h2>Structural Hotspots (${String(projection.riskHotspots.length)})</h2>` +
        `<table><thead><tr><th>Module</th><th>Signal</th><th>Detail</th></tr></thead><tbody>${rows}</tbody></table></section>`,
    );
  }

  if (annotations !== undefined && annotations.decisions.length > 0) {
    const items = annotations.decisions
      .map(
        (d) =>
          `<div class="step-item"><strong>${safe(d.title)}</strong> <span class="mono muted">(${safe(d.id)})</span>` +
          `<p style="margin:6px 0">${safe(d.summary)}</p>` +
          (d.rationale === undefined ? "" : `<p class="muted">${safe(d.rationale)}</p>`) +
          `</div>`,
      )
      .join("\n");
    out.push(`<section class="section-card"><h2>Architectural Decisions</h2><div class="step-list">${items}</div></section>`);
  }

  if (annotations !== undefined && annotations.risks.length > 0) {
    const items = annotations.risks
      .map(
        (r) =>
          `<div class="step-item"><span class="pill ${r.severity === "high" ? "pill-danger" : r.severity === "medium" ? "pill-warn" : "pill-ok"}">${r.severity.toUpperCase()}</span> ` +
          `<strong>${safe(r.title)}</strong><p style="margin:6px 0">${safe(r.summary)}</p></div>`,
      )
      .join("\n");
    out.push(`<section class="section-card"><h2>Annotated Architectural Risks</h2><div class="step-list">${items}</div></section>`);
  }

  const ext = projection.externalSummary;
  const extRows = ext.topExternalTargets
    .map(
      (t) =>
        `<tr><td class="mono">${safe(t.qualifiedName)}</td><td>${safe(t.language ?? "")}</td><td>${String(t.inboundEdgeCount)}</td></tr>`,
    )
    .join("");
  out.push(
    `<section class="section-card"><h2>External &amp; Unresolved Boundaries</h2>` +
      `<p class="muted">${String(ext.nodeCount)} UnknownExternal symbols (${String(ext.unresolvedEdgeCount)} edges) were intentionally kept out of the visual module map to preserve clarity.</p>` +
      (extRows.length > 0
        ? `<table><thead><tr><th>External Reference</th><th>Language</th><th>Inbound Refs</th></tr></thead><tbody>${extRows}</tbody></table>`
        : "") +
      `</section>`,
  );

  return out.join("\n");
}

export function renderMermaidAndMetaHtml(
  prepared: PreparedArchitecture,
  mermaidText: string,
  interactive: boolean,
): string {
  const { projection } = prepared;
  const safe = (v: string): string => safeHtmlText(v, interactive);
  return [
    '<section class="section-card">',
    '<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">',
    "<h2>Mermaid Architecture Diagram Source</h2>",
    interactive ? '<button type="button" id="causoryn-copy-mmd" class="ctrl-btn">Copy Mermaid</button>' : "",
    "</div>",
    '<p class="muted">Paste directly into GitHub Markdown, VS Code Mermaid Preview, Notion, or Mermaid Live.</p>',
    `<pre class="code-block mono" id="causoryn-mmd-source">${safe(mermaidText)}</pre>`,
    "</section>",
    '<section class="section-card">',
    "<h2>Snapshot Provenance &amp; Coverage Boundaries</h2>",
    "<table><tbody>",
    `<tr><th>Snapshot ID</th><td class="mono">${safe(projection.meta.id)}</td></tr>`,
    `<tr><th>Workspace</th><td class="mono">${safe(projection.meta.workspaceId)}</td></tr>`,
    `<tr><th>Revision</th><td class="mono">${safe(projection.meta.revision.id)} (seq ${String(projection.meta.revision.sequence)})</td></tr>`,
    `<tr><th>Analyzers</th><td class="mono">${safe(projection.meta.analyzerFingerprint)}</td></tr>`,
    `<tr><th>State</th><td>${safe(projection.meta.state)}</td></tr>`,
    `<tr><th>Created At</th><td class="mono">${safe(projection.meta.createdAt)}</td></tr>`,
    `<tr><th>Raw Graph Totals</th><td>${String(projection.summary.totalRawNodes)} nodes · ${String(projection.summary.totalRawEdges)} edges · ${String(projection.summary.totalRawEvidence)} evidence</td></tr>`,
    "</tbody></table>",
    "</section>",
  ]
    .filter((l) => l.length > 0)
    .join("\n");
}
