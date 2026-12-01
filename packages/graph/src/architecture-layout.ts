import type { ValidatedArchitectureAnnotations } from "./architecture-annotations-schema.js";
import type {
  ArchitectureProjection,
  ProjectedModule,
  ProjectedModuleEdge,
} from "./architecture-projection.js";
import {
  moduleAnchorId,
  type ArchitectureSvgLayout,
  type LayoutBand,
  type PositionedModuleEdge,
  type PositionedModuleNode,
} from "./architecture-layout-svg.js";

export {
  defangHttpUrls,
  escapeSvgText,
  moduleAnchorId,
  renderArchitectureSvg,
  renderFlowStripSvg,
} from "./architecture-layout-svg.js";
export type {
  ArchitectureSvgLayout,
  FlowStripStep,
  LayoutBand,
  PositionedModuleEdge,
  PositionedModuleNode,
  RenderArchitectureSvgOptions,
} from "./architecture-layout-svg.js";

/**
 * Saf, deterministik, sıfır-bağımlılıklı katmanlı SVG mimari yerleşim motoru.
 */

const CANVAS_PAD_X = 48;
const CANVAS_PAD_Y = 36;
const CARD_W = 256;
const CARD_H = 92;
const COL_GAP = 36;
const ROW_GAP = 76;
const BAND_PAD_X = 20;
const BAND_PAD_TOP = 34;
const BAND_PAD_BOTTOM = 18;
const BAND_GAP_Y = 36;
const MAX_PER_ROW = 5;

function cmpStr(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function resolveDomainForModule(
  mod: ProjectedModule,
  annotations?: ValidatedArchitectureAnnotations,
): { readonly id: string; readonly name: string } {
  if (annotations !== undefined) {
    for (const dom of annotations.domains) {
      if (dom.moduleIds.includes(mod.id)) {
        return { id: dom.id, name: dom.name };
      }
    }
  }
  return { id: `grp:${mod.group}`, name: mod.group };
}

function bandTitleForLayer(layerIndex: number, totalLayers: number, mods: readonly ProjectedModule[]): string {
  if (mods.every((m) => m.isTest)) {
    return `Layer ${String(layerIndex)} — Verification & Tests`;
  }
  if (layerIndex === 0 && mods.some((m) => m.counts.endpoints > 0 || m.counts.handlers > 0)) {
    return `Layer ${String(layerIndex)} — Entrypoints, UI & Presentation`;
  }
  if (layerIndex === 0) {
    return `Layer ${String(layerIndex)} — Top-Level & Orchestration`;
  }
  if (layerIndex === totalLayers - 1 && totalLayers > 1) {
    return `Layer ${String(layerIndex)} — Core, Data & Shared Foundations`;
  }
  return `Layer ${String(layerIndex)} — Application & Services`;
}

export function computeArchitectureLayout(
  projection: ArchitectureProjection,
  annotations?: ValidatedArchitectureAnnotations,
): ArchitectureSvgLayout {
  if (projection.modules.length === 0) {
    return {
      width: 640,
      height: 180,
      nodes: [],
      edges: [],
      bands: [],
    };
  }

  const anchorByModId = new Map<string, string>();
  for (let i = 0; i < projection.modules.length; i++) {
    const m = projection.modules[i];
    if (m !== undefined) anchorByModId.set(m.id, moduleAnchorId(i));
  }

  const domainByModId = new Map<string, { readonly id: string; readonly name: string }>();
  for (const m of projection.modules) {
    domainByModId.set(m.id, resolveDomainForModule(m, annotations));
  }

  // Group modules by topological layer, placing isolated test-only modules in their own bottom band if other layers exist
  const layerMap = new Map<number, ProjectedModule[]>();
  let maxLayer = 0;
  for (const mod of projection.modules) {
    if (mod.layer > maxLayer) maxLayer = mod.layer;
  }
  const hasNonTest = projection.modules.some((m) => !m.isTest);

  for (const mod of projection.modules) {
    const targetLayer =
      hasNonTest && mod.isTest && mod.fanIn === 0 ? maxLayer + 1 : mod.layer;
    let list = layerMap.get(targetLayer);
    if (list === undefined) {
      list = [];
      layerMap.set(targetLayer, list);
    }
    list.push(mod);
  }

  const sortedLayerNums = [...layerMap.keys()].sort((a, b) => a - b);

  // Initial deterministic sort within each layer: domain/group -> primaryLanguage -> id
  for (const layerNum of sortedLayerNums) {
    const list = layerMap.get(layerNum);
    if (list === undefined) continue;
    list.sort((a, b) => {
      const da = domainByModId.get(a.id)?.name ?? a.group;
      const db = domainByModId.get(b.id)?.name ?? b.group;
      const dg = cmpStr(da, db);
      if (dg !== 0) return dg;
      const dl = cmpStr(a.primaryLanguage, b.primaryLanguage);
      if (dl !== 0) return dl;
      return cmpStr(a.id, b.id);
    });
  }

  // Adjacency for barycenter crossing reduction
  const parentsOf = new Map<string, string[]>();
  const childrenOf = new Map<string, string[]>();
  for (const edge of projection.edges) {
    let p = parentsOf.get(edge.to);
    if (p === undefined) {
      p = [];
      parentsOf.set(edge.to, p);
    }
    p.push(edge.from);
    let c = childrenOf.get(edge.from);
    if (c === undefined) {
      c = [];
      childrenOf.set(edge.from, c);
    }
    c.push(edge.to);
  }

  // 2-pass barycenter sweep (downward then upward)
  const orderIndex = new Map<string, number>();
  const refreshOrder = (): void => {
    orderIndex.clear();
    for (const layerNum of sortedLayerNums) {
      const list = layerMap.get(layerNum) ?? [];
      for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (m !== undefined) orderIndex.set(m.id, i);
      }
    }
  };
  refreshOrder();

  const barycenterSort = (list: ProjectedModule[], neighborMap: ReadonlyMap<string, string[]>): void => {
    const scoreOf = new Map<string, number>();
    for (let i = 0; i < list.length; i++) {
      const mod = list[i];
      if (mod === undefined) continue;
      const nbrs = neighborMap.get(mod.id) ?? [];
      const indices: number[] = [];
      for (const nid of nbrs) {
        const idx = orderIndex.get(nid);
        if (idx !== undefined) indices.push(idx);
      }
      const avg =
        indices.length > 0
          ? indices.reduce((s, v) => s + v, 0) / indices.length
          : i;
      scoreOf.set(mod.id, avg);
    }
    list.sort((a, b) => {
      const sa = scoreOf.get(a.id) ?? 0;
      const sb = scoreOf.get(b.id) ?? 0;
      if (Math.abs(sa - sb) > 1e-6) return sa - sb;
      const da = domainByModId.get(a.id)?.name ?? a.group;
      const db = domainByModId.get(b.id)?.name ?? b.group;
      const dg = cmpStr(da, db);
      return dg !== 0 ? dg : cmpStr(a.id, b.id);
    });
  };

  for (let i = 1; i < sortedLayerNums.length; i++) {
    const ln = sortedLayerNums[i];
    if (ln === undefined) continue;
    const list = layerMap.get(ln);
    if (list !== undefined) barycenterSort(list, parentsOf);
    refreshOrder();
  }
  for (let i = sortedLayerNums.length - 2; i >= 0; i--) {
    const ln = sortedLayerNums[i];
    if (ln === undefined) continue;
    const list = layerMap.get(ln);
    if (list !== undefined) barycenterSort(list, childrenOf);
    refreshOrder();
  }

  // Compute max columns across all wrapped rows to center bands cleanly
  let maxCols = 1;
  for (const ln of sortedLayerNums) {
    const list = layerMap.get(ln) ?? [];
    maxCols = Math.max(maxCols, Math.min(list.length, MAX_PER_ROW));
  }
  const innerBandWidth = maxCols * CARD_W + (maxCols - 1) * COL_GAP;
  const bandWidth = innerBandWidth + BAND_PAD_X * 2;

  const positionedNodes: PositionedModuleNode[] = [];
  const nodePosById = new Map<string, PositionedModuleNode>();
  const bands: LayoutBand[] = [];

  let cursorY = CANVAS_PAD_Y;
  let globalRow = 0;

  for (let bIdx = 0; bIdx < sortedLayerNums.length; bIdx++) {
    const ln = sortedLayerNums[bIdx];
    if (ln === undefined) continue;
    const list = layerMap.get(ln) ?? [];
    if (list.length === 0) continue;

    const subRows = Math.ceil(list.length / MAX_PER_ROW);
    const bandHeight =
      BAND_PAD_TOP +
      subRows * CARD_H +
      Math.max(0, subRows - 1) * ROW_GAP +
      BAND_PAD_BOTTOM;

    bands.push({
      index: bIdx,
      title: bandTitleForLayer(bIdx, sortedLayerNums.length, list),
      x: CANVAS_PAD_X,
      y: cursorY,
      width: bandWidth,
      height: bandHeight,
    });

    for (let r = 0; r < subRows; r++) {
      const slice = list.slice(r * MAX_PER_ROW, (r + 1) * MAX_PER_ROW);
      const rowWidth = slice.length * CARD_W + (slice.length - 1) * COL_GAP;
      const startX = CANVAS_PAD_X + BAND_PAD_X + Math.floor((innerBandWidth - rowWidth) / 2);
      const y = cursorY + BAND_PAD_TOP + r * (CARD_H + ROW_GAP);

      for (let c = 0; c < slice.length; c++) {
        const mod = slice[c];
        if (mod === undefined) continue;
        const dom = domainByModId.get(mod.id) ?? { id: `grp:${mod.group}`, name: mod.group };
        const pos: PositionedModuleNode = {
          module: mod,
          domainId: dom.id,
          domainName: dom.name,
          anchorId: anchorByModId.get(mod.id) ?? moduleAnchorId(positionedNodes.length),
          x: startX + c * (CARD_W + COL_GAP),
          y,
          width: CARD_W,
          height: CARD_H,
          row: globalRow,
          col: c,
        };
        positionedNodes.push(pos);
        nodePosById.set(mod.id, pos);
      }
      globalRow += 1;
    }

    cursorY += bandHeight + BAND_GAP_Y;
  }

  const totalHeight = Math.max(220, cursorY - BAND_GAP_Y + CANVAS_PAD_Y);
  let hasAnyUpwardEdge = false;
  for (const edge of projection.edges) {
    const src = nodePosById.get(edge.from);
    const dst = nodePosById.get(edge.to);
    if (src !== undefined && dst !== undefined && dst.y < src.y) {
      hasAnyUpwardEdge = true;
      break;
    }
  }
  const rightGutter = hasAnyUpwardEdge ? 92 : 0;
  const totalWidth = CANVAS_PAD_X * 2 + bandWidth + rightGutter;

  // Port spreading for edges leaving / entering each node
  const outEdgesByNode = new Map<string, ProjectedModuleEdge[]>();
  const inEdgesByNode = new Map<string, ProjectedModuleEdge[]>();
  for (const edge of projection.edges) {
    let outs = outEdgesByNode.get(edge.from);
    if (outs === undefined) {
      outs = [];
      outEdgesByNode.set(edge.from, outs);
    }
    outs.push(edge);
    let ins = inEdgesByNode.get(edge.to);
    if (ins === undefined) {
      ins = [];
      inEdgesByNode.set(edge.to, ins);
    }
    ins.push(edge);
  }
  for (const list of outEdgesByNode.values()) {
    list.sort((a, b) => {
      const xa = nodePosById.get(a.to)?.x ?? 0;
      const xb = nodePosById.get(b.to)?.x ?? 0;
      return xa !== xb ? xa - xb : cmpStr(a.id, b.id);
    });
  }
  for (const list of inEdgesByNode.values()) {
    list.sort((a, b) => {
      const xa = nodePosById.get(a.from)?.x ?? 0;
      const xb = nodePosById.get(b.from)?.x ?? 0;
      return xa !== xb ? xa - xb : cmpStr(a.id, b.id);
    });
  }

  const portOffset = (index: number, count: number, span: number): number => {
    if (count <= 1) return span / 2;
    const pad = Math.min(28, span * 0.16);
    const usable = span - pad * 2;
    return pad + (usable * index) / (count - 1);
  };

  let backEdgeSlot = 0;
  const positionedEdges: PositionedModuleEdge[] = [];

  for (const edge of projection.edges) {
    const src = nodePosById.get(edge.from);
    const dst = nodePosById.get(edge.to);
    if (src === undefined || dst === undefined) continue;

    const outs = outEdgesByNode.get(edge.from) ?? [edge];
    const ins = inEdgesByNode.get(edge.to) ?? [edge];
    const outIdx = Math.max(0, outs.indexOf(edge));
    const inIdx = Math.max(0, ins.indexOf(edge));

    const isBackEdge = dst.y < src.y || (dst.y === src.y && edge.isCycle && dst.x < src.x);
    let pathD: string;
    let labelX: number;
    let labelY: number;

    if (dst.y > src.y) {
      const x1 = Math.round(src.x + portOffset(outIdx, outs.length, src.width));
      const y1 = src.y + src.height;
      const x2 = Math.round(dst.x + portOffset(inIdx, ins.length, dst.width));
      const y2 = dst.y;
      const dy = Math.max(36, Math.round((y2 - y1) * 0.48));
      pathD = `M ${String(x1)} ${String(y1)} C ${String(x1)} ${String(y1 + dy)}, ${String(x2)} ${String(y2 - dy)}, ${String(x2)} ${String(y2)}`;
      labelX = Math.round((x1 + x2) / 2);
      labelY = Math.round((y1 + y2) / 2);
    } else if (dst.y === src.y) {
      const goingRight = dst.x >= src.x;
      const x1 = goingRight ? src.x + src.width : src.x;
      const y1 = src.y + Math.round(src.height * (edge.isCycle ? 0.68 : 0.35));
      const x2 = goingRight ? dst.x : dst.x + dst.width;
      const y2 = dst.y + Math.round(dst.height * (edge.isCycle ? 0.68 : 0.35));
      const arch = edge.isCycle ? 34 : -28;
      const midX = Math.round((x1 + x2) / 2);
      const ctrlY = Math.round(y1 + arch);
      pathD = `M ${String(x1)} ${String(y1)} Q ${String(midX)} ${String(ctrlY)}, ${String(x2)} ${String(y2)}`;
      labelX = midX;
      labelY = Math.round((y1 + ctrlY) / 2);
    } else {
      backEdgeSlot += 1;
      const x1 = src.x + src.width;
      const y1 = src.y + Math.round(src.height * 0.5);
      const x2 = dst.x + dst.width;
      const y2 = dst.y + Math.round(dst.height * 0.5);
      const gutterX = CANVAS_PAD_X + bandWidth + 18 + ((backEdgeSlot - 1) % 4) * 14;
      pathD = `M ${String(x1)} ${String(y1)} C ${String(gutterX)} ${String(y1)}, ${String(gutterX)} ${String(y2)}, ${String(x2)} ${String(y2)}`;
      labelX = gutterX - 8;
      labelY = Math.round((y1 + y2) / 2);
    }

    const topKind = edge.kinds[0]?.kind ?? "DEPENDS_ON";
    const labelText = edge.weight > 1 ? `×${String(edge.weight)}` : topKind;

    positionedEdges.push({
      edge,
      pathD,
      labelX,
      labelY,
      labelText,
      isBackEdge,
    });
  }

  return {
    width: totalWidth,
    height: totalHeight,
    nodes: positionedNodes,
    edges: positionedEdges,
    bands,
  };
}
