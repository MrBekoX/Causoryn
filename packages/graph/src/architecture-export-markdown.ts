import {
  canonicalJson,
  escapeMarkdownBlock,
  escapeMarkdownInline,
  escapeMarkdownTableCell,
  escapeMermaidLabel,
  markdownCodeSpan,
  withoutDerivedLayer,
  type SnapshotGraph,
} from "@causoryn/domain";

import {
  validateArchitectureAnnotations,
  type ArchitectureAnnotations,
  type ValidatedArchitectureAnnotations,
} from "./architecture-annotations.js";
import {
  defangHttpUrls,
  escapeSvgText,
} from "./architecture-layout.js";
import {
  projectArchitecture,
  type ArchitectureProjection,
  type ArchitectureProjectionOptions,
  type ProjectedEvidenceRecord,
  type ProjectedModule,
} from "./architecture-projection.js";

export interface PreparedArchitecture {
  readonly projection: ArchitectureProjection;
  readonly annotations?: ValidatedArchitectureAnnotations;
  readonly evidenceCatalog: Readonly<Record<string, ProjectedEvidenceRecord>>;
}

function cmpStr(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function escapeHtml(value: string): string {
  return escapeSvgText(value).replace(/\|/g, "&#124;");
}

export function safeHtmlText(value: string, interactive: boolean): string {
  const escaped = escapeHtml(value);
  return interactive ? escaped : defangHttpUrls(escaped);
}

export function escapeJsonForScriptIsland(json: string): string {
  return json
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function escapeMarkdownProse(value: string): string {
  return escapeMarkdownBlock(value).trim();
}

export function prepareArchitecture(
  fullSnapshot: SnapshotGraph,
  options?: ArchitectureProjectionOptions,
  rawAnnotations?: ArchitectureAnnotations,
): PreparedArchitecture {
  // Annotations ground themselves in what the projection shows, which has no derived layer.
  const snapshot = withoutDerivedLayer(fullSnapshot);
  const projection = projectArchitecture(snapshot, options);
  const annotations =
    rawAnnotations === undefined
      ? undefined
      : validateArchitectureAnnotations(rawAnnotations, projection, snapshot);

  // Merge any additional evidence referenced by annotations.decisions / annotations.risks
  const extraIds = new Set<string>();
  if (annotations !== undefined) {
    for (const d of annotations.decisions) {
      for (const eid of d.evidenceIds ?? []) extraIds.add(eid);
    }
    for (const r of annotations.risks) {
      for (const eid of r.evidenceIds ?? []) extraIds.add(eid);
    }
  }
  const mergedEvidence: Record<string, ProjectedEvidenceRecord> = Object.assign(
    Object.create(null) as Record<string, ProjectedEvidenceRecord>,
    projection.evidenceCatalog,
  );
  if (extraIds.size > 0) {
    const byId = new Map(snapshot.evidence.map((e) => [e.id, e]));
    for (const eid of [...extraIds].sort(cmpStr)) {
      if (Object.hasOwn(mergedEvidence, eid)) continue;
      const ev = byId.get(eid);
      if (ev === undefined) continue;
      mergedEvidence[eid] = {
        id: ev.id,
        kind: ev.kind,
        analyzerId: ev.analyzerId,
        analyzerVersion: ev.analyzerVersion,
        rationale: ev.rationale,
        ...(ev.span === undefined
          ? {}
          : {
              span: {
                relativePath: ev.span.relativePath.replace(/\\/g, "/"),
                startLine: ev.span.startLine,
                endLine: ev.span.endLine,
              },
            }),
      };
    }
  }

  return {
    projection,
    ...(annotations === undefined ? {} : { annotations }),
    evidenceCatalog: mergedEvidence,
  };
}

/* ------------------------------------------------------------------ */
/* 1. Clean Renderable Mermaid Serializer                              */
/* ------------------------------------------------------------------ */

function mermaidClassForModule(mod: ProjectedModule, cycleModIds: ReadonlySet<string>): string {
  if (cycleModIds.has(mod.id)) return "cycleMod";
  if (mod.isTest) return "testMod";
  if (mod.primaryLanguage === "typescript" || mod.primaryLanguage === "javascript") return "tsMod";
  if (mod.primaryLanguage === "csharp") return "csMod";
  if (mod.primaryLanguage === "python") return "pyMod";
  if (mod.primaryLanguage === "go") return "goMod";
  if (mod.primaryLanguage === "rust") return "rsMod";
  if (mod.primaryLanguage === "java") return "javaMod";
  if (mod.primaryLanguage === "kotlin") return "kotlinMod";
  if (mod.primaryLanguage === "php") return "phpMod";
  return "otherMod";
}

export function renderArchitectureMermaidFromPrepared(prepared: PreparedArchitecture): string {
  const { projection, annotations } = prepared;
  const lines: string[] = ["flowchart TB"];

  if (projection.modules.length === 0) {
    return "flowchart TB\n";
  }

  const mmdIdByModId = new Map<string, string>();
  for (let i = 0; i < projection.modules.length; i++) {
    const m = projection.modules[i];
    if (m !== undefined) mmdIdByModId.set(m.id, `m${String(i)}`);
  }

  // Group modules by Host-LLM domains first, then auto-inferred container group
  const groupBuckets = new Map<string, { readonly title: string; readonly mods: ProjectedModule[] }>();
  const claimed = new Set<string>();
  const modById = new Map(projection.modules.map((m) => [m.id, m]));

  if (annotations !== undefined) {
    for (const dom of annotations.domains) {
      const mods: ProjectedModule[] = [];
      for (const mid of dom.moduleIds) {
        const m = modById.get(mid);
        if (m !== undefined) {
          mods.push(m);
          claimed.add(mid);
        }
      }
      if (mods.length > 0) {
        groupBuckets.set(`dom:${dom.id}`, { title: dom.name, mods });
      }
    }
  }

  for (const m of projection.modules) {
    if (claimed.has(m.id)) continue;
    const key = `grp:${m.group}`;
    let bucket = groupBuckets.get(key);
    if (bucket === undefined) {
      bucket = { title: m.group, mods: [] };
      groupBuckets.set(key, bucket);
    }
    bucket.mods.push(m);
  }

  const cycleModIds = new Set(projection.cycles.flatMap((c) => c.moduleIds));
  const sortedGroupKeys = [...groupBuckets.keys()].sort(cmpStr);
  let sgIndex = 0;

  for (const gKey of sortedGroupKeys) {
    const bucket = groupBuckets.get(gKey);
    if (bucket === undefined || bucket.mods.length === 0) continue;
    const sgId = `sg${String(sgIndex)}`;
    sgIndex += 1;
    lines.push(`  subgraph ${sgId}["${escapeMermaidLabel(bucket.title, 48)}"]`);
    for (const mod of bucket.mods) {
      const mmdId = mmdIdByModId.get(mod.id) ?? "m0";
      const stats = [
        `${String(mod.counts.files)}f`,
        `${String(mod.counts.totalSymbols)}sym`,
        ...(mod.counts.endpoints > 0 ? [`${String(mod.counts.endpoints)}ep`] : []),
        mod.primaryLanguage,
      ].join(" · ");
      const cls = mermaidClassForModule(mod, cycleModIds);
      lines.push(
        `    ${mmdId}["${escapeMermaidLabel(mod.label, 40)}<br/>${escapeMermaidLabel(stats, 40)}"]:::${cls}`,
      );
    }
    lines.push("  end");
  }

  const cycleEdgeIndices: number[] = [];
  let emittedEdgeIdx = 0;
  for (const edge of projection.edges) {
    const fromId = mmdIdByModId.get(edge.from);
    const toId = mmdIdByModId.get(edge.to);
    if (fromId === undefined || toId === undefined) continue;
    const topKind = edge.kinds[0]?.kind ?? "DEPENDS_ON";
    const arrow = edge.resolution === "verified" && !edge.isCycle ? "-->" : "-.->";
    const suffix = edge.isCycle ? " CYCLE" : edge.resolution === "verified" ? "" : ` ${edge.resolution}`;
    const label = `${topKind} ×${String(edge.weight)}${suffix}`;
    lines.push(`  ${fromId} ${arrow}|"${escapeMermaidLabel(label, 36)}"| ${toId}`);
    if (edge.isCycle) cycleEdgeIndices.push(emittedEdgeIdx);
    emittedEdgeIdx += 1;
  }

  lines.push("  classDef tsMod fill:#eff6ff,stroke:#3b82f6,stroke-width:1.5px,color:#1e3a8a");
  lines.push("  classDef csMod fill:#f5f3ff,stroke:#8b5cf6,stroke-width:1.5px,color:#4c1d95");
  lines.push("  classDef pyMod fill:#ecfdf5,stroke:#10b981,stroke-width:1.5px,color:#065f46");
  lines.push("  classDef goMod fill:#ecfeff,stroke:#06b6d4,stroke-width:1.5px,color:#164e63");
  lines.push("  classDef rsMod fill:#fff7ed,stroke:#f97316,stroke-width:1.5px,color:#7c2d12");
  lines.push("  classDef javaMod fill:#f0f9ff,stroke:#0ea5e9,stroke-width:1.5px,color:#0c4a6e");
  lines.push("  classDef kotlinMod fill:#fdf4ff,stroke:#c026d3,stroke-width:1.5px,color:#701a75");
  lines.push("  classDef phpMod fill:#eef2ff,stroke:#4f46e5,stroke-width:1.5px,color:#312e81");
  lines.push("  classDef testMod fill:#f8fafc,stroke:#94a3b8,stroke-dasharray:4 3,color:#334155");
  lines.push("  classDef cycleMod fill:#fef2f2,stroke:#ef4444,stroke-width:2px,color:#991b1b");
  lines.push("  classDef otherMod fill:#f8fafc,stroke:#64748b,stroke-width:1.5px,color:#1e293b");

  for (const idx of cycleEdgeIndices) {
    lines.push(`  linkStyle ${String(idx)} stroke:#ef4444,stroke-width:2px,stroke-dasharray:5 3`);
  }

  return `${lines.join("\n")}\n`;
}

export function serializeArchitectureMermaid(
  snapshot: SnapshotGraph,
  options?: ArchitectureProjectionOptions,
  annotations?: ArchitectureAnnotations,
): string {
  return renderArchitectureMermaidFromPrepared(prepareArchitecture(snapshot, options, annotations));
}

/* ------------------------------------------------------------------ */
/* 2. Architecture Blueprint JSON Serializer                           */
/* ------------------------------------------------------------------ */

export function serializeArchitectureJsonFromPrepared(prepared: PreparedArchitecture): string {
  const { projection, annotations, evidenceCatalog } = prepared;
  const payload = {
    meta: projection.meta,
    view: "architecture" as const,
    summary: projection.summary,
    modules: projection.modules,
    edges: projection.edges,
    cycles: projection.cycles,
    entrypoints: projection.entrypoints,
    contracts: projection.contracts,
    flows: projection.deterministicFlows,
    externalSummary: projection.externalSummary,
    riskHotspots: projection.riskHotspots,
    evidence: evidenceCatalog,
    ...(annotations === undefined ? {} : { annotations }),
  };
  return canonicalJson(payload as never);
}

export function serializeArchitectureJson(
  snapshot: SnapshotGraph,
  options?: ArchitectureProjectionOptions,
  annotations?: ArchitectureAnnotations,
): string {
  return serializeArchitectureJsonFromPrepared(prepareArchitecture(snapshot, options, annotations));
}

/* ------------------------------------------------------------------ */
/* 3. Architecture Brief Markdown Serializer                           */
/* ------------------------------------------------------------------ */

export function serializeArchitectureMarkdownFromPrepared(prepared: PreparedArchitecture): string {
  const { projection, annotations } = prepared;
  const mermaid = renderArchitectureMermaidFromPrepared(prepared).trimEnd();
  const noteByModId = new Map(
    (annotations?.moduleNotes ?? []).map((n) => [n.moduleId, n]),
  );

  const lines: string[] = [];
  lines.push("# Causoryn Architecture Documentation");
  lines.push("");

  if (annotations?.title !== undefined) {
    lines.push(`> **${escapeMarkdownInline(annotations.title)}**`);
    lines.push("");
  }
  if (annotations?.architectureStyle !== undefined) {
    lines.push(`- **Architecture Style:** ${escapeMarkdownInline(annotations.architectureStyle)}`);
  }
  if (annotations?.executiveSummary !== undefined) {
    lines.push("");
    lines.push("## Executive Summary");
    lines.push("");
    lines.push(escapeMarkdownProse(annotations.executiveSummary));
  }

  lines.push("");
  lines.push("## Snapshot & Coverage");
  lines.push("");
  lines.push(`- id: ${escapeMarkdownInline(projection.meta.id)}`);
  lines.push(`- workspaceId: ${escapeMarkdownInline(projection.meta.workspaceId)}`);
  lines.push(
    `- revision: ${escapeMarkdownInline(projection.meta.revision.id)} (sequence ${String(projection.meta.revision.sequence)})`,
  );
  lines.push(`- state: ${escapeMarkdownInline(projection.meta.state)}`);
  lines.push(`- createdAt: ${escapeMarkdownInline(projection.meta.createdAt)}`);
  lines.push(
    `- analyzed: ${String(projection.summary.analyzedFiles)} files · ${String(projection.summary.moduleCount)} modules · ${String(projection.summary.moduleEdgeCount)} module links · ${String(projection.summary.cycleCount)} circular dependencies · ${String(projection.summary.entrypointCount)} entrypoints`,
  );
  lines.push(
    `- raw graph: ${String(projection.summary.totalRawNodes)} nodes · ${String(projection.summary.totalRawEdges)} edges (${String(projection.summary.resolutionCounts.verified)} verified, ${String(projection.summary.resolutionCounts.heuristic)} heuristic, ${String(projection.summary.resolutionCounts.unresolved)} unresolved) · ${String(projection.externalSummary.nodeCount)} external references excluded from map`,
  );

  if (projection.summary.languages.length > 0) {
    lines.push(
      `- languages: ${projection.summary.languages.map((l) => `${escapeMarkdownInline(l.language)} (${String(l.fileCount)} files)`).join(", ")}`,
    );
  }

  lines.push("");
  lines.push("## Architecture Diagram");
  lines.push("");
  lines.push("```mermaid");
  lines.push(mermaid);
  lines.push("```");
  lines.push("");

  if (annotations !== undefined && annotations.domains.length > 0) {
    lines.push("## Domains & Subsystems");
    lines.push("");
    for (const dom of annotations.domains) {
      lines.push(
        `### ${escapeMarkdownInline(dom.name)}${dom.layer === undefined ? "" : ` (${escapeMarkdownInline(dom.layer)})`}`,
      );
      lines.push("");
      lines.push(escapeMarkdownProse(dom.description));
      lines.push("");
      lines.push(`- Modules: ${dom.moduleIds.map((id) => markdownCodeSpan(id)).join(", ")}`);
      lines.push("");
    }
  }

  lines.push(`## Modules (${String(projection.modules.length)})`);
  lines.push("");
  lines.push("| Module | Group | Layer | Lang | Files | Symbols | Fan-In/Out | Summary / Key Symbols |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const m of projection.modules) {
    const note = noteByModId.get(m.id);
    const keySyms = m.keySymbols.slice(0, 4).map((s) => s.qualifiedName).join(", ");
    const desc =
      note !== undefined
        ? `${note.summary}${keySyms.length > 0 ? ` — Key: ${keySyms}` : ""}`
        : keySyms.length > 0
          ? keySyms
          : m.path;
    lines.push(
      `| ${escapeMarkdownTableCell(m.label)} | ${escapeMarkdownTableCell(m.group)} | L${String(m.layer)} | ${escapeMarkdownTableCell(m.primaryLanguage)} | ${String(m.counts.files)} | ${String(m.counts.totalSymbols)} | ${String(m.fanIn)}/${String(m.fanOut)} | ${escapeMarkdownTableCell(desc)} |`,
    );
  }
  lines.push("");

  if (annotations !== undefined && annotations.flows.length > 0) {
    lines.push(`## Guided Flows (${String(annotations.flows.length)})`);
    lines.push("");
    for (const flow of annotations.flows) {
      lines.push(`### ${escapeMarkdownInline(flow.title)}`);
      lines.push("");
      lines.push(escapeMarkdownProse(flow.description));
      lines.push("");
      for (let i = 0; i < flow.steps.length; i++) {
        const s = flow.steps[i];
        if (s === undefined) continue;
        lines.push(
          `${String(i + 1)}. **${escapeMarkdownInline(s.label)}**${s.moduleId === undefined ? "" : ` (${markdownCodeSpan(s.moduleId)})`} — ${escapeMarkdownInline(s.explanation)}`,
        );
      }
      lines.push("");
    }
  }

  if (projection.deterministicFlows.length > 0) {
    lines.push(`## Deterministic Critical Flows (${String(projection.deterministicFlows.length)})`);
    lines.push("");
    for (const flow of projection.deterministicFlows) {
      const chain = [
        flow.entryQualifiedName,
        ...flow.steps.map((s) => s.qualifiedName),
      ]
        .map(escapeMarkdownInline)
        .join(" -> ");
      lines.push(`- ${chain}`);
    }
    lines.push("");
  }

  if (annotations !== undefined && annotations.guidedTour.length > 0) {
    lines.push(`## Onboarding Guided Tour (${String(annotations.guidedTour.length)} steps)`);
    lines.push("");
    for (const stop of annotations.guidedTour) {
      lines.push(
        `${String(stop.step)}. **${escapeMarkdownInline(stop.title)}**${stop.targetModuleId === undefined ? "" : ` (${markdownCodeSpan(stop.targetModuleId)})`} — ${escapeMarkdownInline(stop.explanation)}`,
      );
    }
    lines.push("");
  }

  if (projection.entrypoints.length > 0) {
    lines.push(`## Entrypoints (${String(projection.entrypoints.length)})`);
    lines.push("");
    lines.push("| Kind | Name | Module | Location |");
    lines.push("| --- | --- | --- | --- |");
    for (const ep of projection.entrypoints.slice(0, 40)) {
      const loc =
        ep.relativePath === undefined
          ? ""
          : `${ep.relativePath}${ep.startLine === undefined ? "" : `:${String(ep.startLine)}`}`;
      lines.push(
        `| ${escapeMarkdownTableCell(ep.kind)} | ${escapeMarkdownTableCell(ep.qualifiedName)} | ${escapeMarkdownTableCell(ep.moduleId)} | ${escapeMarkdownTableCell(loc)} |`,
      );
    }
    lines.push("");
  }

  if (projection.cycles.length > 0 || projection.riskHotspots.length > 0) {
    lines.push("## Cycles & Risk Hotspots");
    lines.push("");
    for (const c of projection.cycles) {
      lines.push(
        `- **Cycle ${escapeMarkdownInline(c.id)}** (${String(c.edgeCount)} edges): ${c.moduleIds.map((id) => markdownCodeSpan(id)).join(" ↔ ")}`,
      );
    }
    for (const h of projection.riskHotspots) {
      lines.push(
        `- **${escapeMarkdownInline(h.label)}** [${escapeMarkdownInline(h.reason)}]: ${escapeMarkdownInline(h.detail)}`,
      );
    }
    lines.push("");
  }

  if (annotations !== undefined && annotations.decisions.length > 0) {
    lines.push("## Architectural Decisions");
    lines.push("");
    for (const d of annotations.decisions) {
      lines.push(`- **${escapeMarkdownInline(d.title)}:** ${escapeMarkdownInline(d.summary)}`);
    }
    lines.push("");
  }

  if (annotations !== undefined && annotations.risks.length > 0) {
    lines.push("## Annotated Risks");
    lines.push("");
    for (const r of annotations.risks) {
      lines.push(
        `- **[${r.severity.toUpperCase()}] ${escapeMarkdownInline(r.title)}:** ${escapeMarkdownInline(r.summary)}`,
      );
    }
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function serializeArchitectureMarkdown(
  snapshot: SnapshotGraph,
  options?: ArchitectureProjectionOptions,
  annotations?: ArchitectureAnnotations,
): string {
  return serializeArchitectureMarkdownFromPrepared(
    prepareArchitecture(snapshot, options, annotations),
  );
}
