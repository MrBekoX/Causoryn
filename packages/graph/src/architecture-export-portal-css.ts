export const ARCHITECTURE_ZERO_JS_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

export const PORTAL_BASE_CSS = `
:root {
  color-scheme: dark light;
  --bg: #0b1120;
  --bg-elev: #111827;
  --bg-card: #162033;
  --bg-band: rgba(30, 41, 59, 0.55);
  --border: #26344d;
  --border-strong: #3b4f73;
  --text: #e2e8f0;
  --muted: #94a3b8;
  --accent: #3b82f6;
  --accent-soft: rgba(59, 130, 246, 0.16);
  --ok: #10b981;
  --warn: #f59e0b;
  --danger: #ef4444;
  --shadow: 0 8px 24px rgba(2, 6, 23, 0.35);
}
#theme-light:checked ~ .portal-shell {
  --bg: #f8fafc;
  --bg-elev: #ffffff;
  --bg-card: #ffffff;
  --bg-band: rgba(226, 232, 240, 0.52);
  --border: #cbd5e1;
  --border-strong: #94a3b8;
  --text: #0f172a;
  --muted: #475569;
  --accent: #2563eb;
  --accent-soft: rgba(37, 99, 235, 0.12);
  --shadow: 0 4px 16px rgba(15, 23, 42, 0.08);
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
  background: var(--bg);
  color: var(--text);
  line-height: 1.5;
}
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0,0,0,0); }
.portal-shell { min-height: 100vh; background: var(--bg); color: var(--text); padding: 20px 24px 48px; }
.portal-inner { max-width: 1520px; margin: 0 auto; }
.hero {
  background: var(--bg-elev);
  border: 1px solid var(--border);
  border-radius: 16px;
  padding: 20px 24px;
  box-shadow: var(--shadow);
  margin-bottom: 16px;
}
.hero-top { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; flex-wrap: wrap; }
.hero h1 { margin: 0; font-size: 1.45rem; letter-spacing: -0.02em; }
.hero-sub { margin: 6px 0 0; color: var(--muted); font-size: 0.92rem; max-width: 960px; }
.badge-row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
.pill {
  display: inline-flex; align-items: center; gap: 5px;
  padding: 3px 10px; border-radius: 999px; font-size: 0.76rem; font-weight: 600;
  border: 1px solid var(--border); background: var(--bg-card); color: var(--text);
}
.pill-accent { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); }
.pill-ok { border-color: rgba(16,185,129,.45); color: var(--ok); }
.pill-warn { border-color: rgba(245,158,11,.45); color: var(--warn); }
.pill-danger { border-color: rgba(239,68,68,.45); color: var(--danger); }
.theme-btn {
  cursor: pointer; user-select: none;
  padding: 6px 12px; border-radius: 8px; border: 1px solid var(--border);
  background: var(--bg-card); color: var(--text); font-size: 0.82rem; font-weight: 600;
}
.kpi-grid {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 10px; margin-top: 14px;
}
.kpi {
  background: var(--bg-card); border: 1px solid var(--border); border-radius: 12px; padding: 10px 14px;
}
.kpi-val { font-size: 1.25rem; font-weight: 700; letter-spacing: -0.02em; }
.kpi-lbl { font-size: 0.74rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }

/* Tabs */
.tab-bar { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 14px; border-bottom: 1px solid var(--border); padding-bottom: 10px; }
.tab-lbl {
  cursor: pointer; padding: 7px 14px; border-radius: 10px; font-size: 0.86rem; font-weight: 600;
  color: var(--muted); border: 1px solid transparent; background: transparent;
}
.tab-lbl:hover { color: var(--text); background: var(--bg-elev); }
.tab-panel { display: none; }
#tab-map:checked ~ .portal-shell .tab-bar label[for="tab-map"],
#tab-flows:checked ~ .portal-shell .tab-bar label[for="tab-flows"],
#tab-modules:checked ~ .portal-shell .tab-bar label[for="tab-modules"],
#tab-risks:checked ~ .portal-shell .tab-bar label[for="tab-risks"],
#tab-mermaid:checked ~ .portal-shell .tab-bar label[for="tab-mermaid"] {
  background: var(--accent-soft); color: var(--accent); border-color: var(--accent);
}
#tab-map:checked ~ .portal-shell #panel-map,
#tab-flows:checked ~ .portal-shell #panel-flows,
#tab-modules:checked ~ .portal-shell #panel-modules,
#tab-risks:checked ~ .portal-shell #panel-risks,
#tab-mermaid:checked ~ .portal-shell #panel-mermaid {
  display: block;
}

/* Diagram canvas & zoom presets */
.toolbar {
  display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center;
  gap: 10px; padding: 10px 14px; background: var(--bg-elev);
  border: 1px solid var(--border); border-radius: 12px 12px 0 0;
}
.legend { display: flex; flex-wrap: wrap; gap: 12px; font-size: 0.78rem; color: var(--muted); align-items: center; }
.leg-dot { display: inline-block; width: 10px; height: 10px; border-radius: 999px; margin-right: 4px; vertical-align: middle; }
.zoom-group { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.zoom-lbl, .ctrl-btn {
  cursor: pointer; padding: 4px 10px; border-radius: 8px; font-size: 0.78rem; font-weight: 600;
  border: 1px solid var(--border); background: var(--bg-card); color: var(--text);
}
.ctrl-btn:hover, .zoom-lbl:hover { border-color: var(--accent); }
.canvas-wrap {
  background: var(--bg-elev); border: 1px solid var(--border); border-top: none;
  border-radius: 0 0 12px 12px; overflow: auto; max-height: 76vh; padding: 12px;
  position: relative;
}
.arch-svg { display: block; margin: 0 auto; max-width: 100%; height: auto; }
#zoom-fit:checked ~ .portal-shell .arch-svg { width: 100%; max-width: 100%; height: auto; }
#zoom-75:checked ~ .portal-shell .arch-svg { width: 75%; max-width: none; height: auto; }
#zoom-100:checked ~ .portal-shell .arch-svg { width: auto; max-width: none; height: auto; }
#zoom-130:checked ~ .portal-shell .arch-svg { width: 130%; max-width: none; height: auto; }
#zoom-fit:checked ~ .portal-shell label[for="zoom-fit"],
#zoom-75:checked ~ .portal-shell label[for="zoom-75"],
#zoom-100:checked ~ .portal-shell label[for="zoom-100"],
#zoom-130:checked ~ .portal-shell label[for="zoom-130"] {
  border-color: var(--accent); background: var(--accent-soft); color: var(--accent);
}

/* SVG elements */
.band-rect { fill: var(--bg-band); stroke: var(--border); stroke-width: 1; }
.band-title { fill: var(--muted); font-size: 11px; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; }
.node-card { fill: var(--bg-card); stroke: var(--border-strong); stroke-width: 1.4; transition: stroke 0.15s, opacity 0.15s; }
.arch-node:hover .node-card, .arch-node.is-selected .node-card { stroke: var(--accent); stroke-width: 2.5; }
.arch-node.node-cycle .node-card { stroke: var(--danger); stroke-width: 2; }
.arch-node.node-test .node-card { stroke-dasharray: 5 3; }
.arch-node.is-dimmed, .arch-edge.is-dimmed { opacity: 0.18; }
.node-title { fill: var(--text); font-size: 13px; font-weight: 700; }
.node-meta { fill: var(--muted); font-size: 11px; }
.node-sub { fill: var(--muted); font-size: 10.5px; opacity: 0.9; }
.node-badge { font-size: 9px; font-weight: 700; letter-spacing: 0.04em; }
.svg-node-link { text-decoration: none; cursor: pointer; }
.edge-hit { stroke: transparent; stroke-width: 12; cursor: pointer; }
.edge-pill { fill: var(--bg-elev); stroke: var(--border); stroke-width: 1; }
.edge-label { fill: var(--muted); font-size: 9.5px; font-weight: 600; pointer-events: none; }
.arch-edge:hover .edge-path, .arch-edge.is-selected .edge-path { stroke-width: 3.4; }
.svg-empty { fill: var(--muted); font-size: 14px; }

/* Flow strip SVG */
.flow-svg-wrap { overflow-x: auto; padding: 6px 0; }
.flow-box { fill: var(--bg-card); stroke: var(--accent); stroke-width: 1.4; }
.flow-step-title { fill: var(--text); font-size: 12px; font-weight: 700; }
.flow-step-sub { fill: var(--muted); font-size: 10.5px; }
.flow-arrow { stroke: var(--accent); stroke-width: 2; }
.flow-arrow-head { fill: var(--accent); }

/* Cards, grids, details, tables */
.section-card {
  background: var(--bg-elev); border: 1px solid var(--border); border-radius: 14px;
  padding: 16px 20px; margin-top: 14px;
}
.section-card h2 { margin: 0 0 12px; font-size: 1.08rem; }
.section-card h3 { margin: 0 0 8px; font-size: 0.96rem; }
.card-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(360px, 1fr)); gap: 12px; }
details.mod-detail {
  background: var(--bg-card); border: 1px solid var(--border); border-radius: 12px;
  padding: 12px 14px; scroll-margin-top: 20px;
}
details.mod-detail:target { border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent-soft); }
details.mod-detail summary {
  cursor: pointer; font-weight: 700; list-style: none; display: flex;
  justify-content: space-between; align-items: center; gap: 8px;
}
details.mod-detail summary::-webkit-details-marker { display: none; }
.detail-body { margin-top: 10px; font-size: 0.85rem; border-top: 1px solid var(--border); padding-top: 10px; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.8rem; }
.muted { color: var(--muted); }
a.jump { color: var(--accent); text-decoration: none; font-weight: 600; }
a.jump:hover { text-decoration: underline; }
table { width: 100%; border-collapse: collapse; font-size: 0.82rem; margin-top: 8px; }
th, td { border: 1px solid var(--border); padding: 6px 8px; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
th { background: var(--bg-card); color: var(--muted); font-weight: 600; }
pre.code-block {
  background: var(--bg-card); border: 1px solid var(--border); border-radius: 10px;
  padding: 14px; overflow-x: auto; font-size: 0.82rem; line-height: 1.45;
}
.step-list { list-style: none; padding: 0; margin: 0; display: grid; gap: 10px; }
.step-item {
  background: var(--bg-card); border: 1px solid var(--border); border-radius: 10px; padding: 12px 14px;
}

/* Interactive workspace split layout */
.inter-grid { display: grid; grid-template-columns: minmax(0, 1fr) 370px; gap: 14px; align-items: start; }
@media (max-width: 1080px) { .inter-grid { grid-template-columns: 1fr; } }
.inspector-pane {
  background: var(--bg-elev); border: 1px solid var(--border); border-radius: 12px;
  padding: 16px; max-height: 82vh; overflow-y: auto; position: sticky; top: 16px;
}
.filter-bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.search-input {
  background: var(--bg-card); border: 1px solid var(--border); color: var(--text);
  border-radius: 8px; padding: 6px 10px; font-size: 0.82rem; min-width: 210px;
}
.filter-select {
  background: var(--bg-card); border: 1px solid var(--border); color: var(--text);
  border-radius: 8px; padding: 5px 8px; font-size: 0.8rem;
}
.canvas-stage { cursor: grab; overflow: hidden; height: 68vh; min-height: 440px; }
.canvas-stage.is-panning { cursor: grabbing; }
.stage-inner { transform-origin: 0 0; will-change: transform; }
.ev-card { background: var(--bg-card); border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; margin-top: 6px; font-size: 0.78rem; }
`;
