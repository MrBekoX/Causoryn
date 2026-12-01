import { createHash } from "node:crypto";

/**
 * Sıfır innerHTML / sıfır fetch / sıfır eval gömülü etkileşim betiği.
 * Yalnızca document.createElement + textContent + SVG transform/classList kullanır.
 */
export const INTERACTIVE_PORTAL_JS = `(function(){
  "use strict";
  var island = document.getElementById("causoryn-portal-data");
  if (!island) return;
  var data = JSON.parse(island.textContent || "{}");
  var modById = Object.create(null);
  (data.modules || []).forEach(function(m){ modById[m.id] = m; });
  var edgeById = Object.create(null);
  (data.edges || []).forEach(function(e){ edgeById[e.id] = e; });
  var noteByModId = Object.create(null);
  ((data.annotations && data.annotations.moduleNotes) || []).forEach(function(n){ noteByModId[n.moduleId] = n; });
  var evidenceById = Object.create(null);
  if (data.evidence && typeof data.evidence === "object") {
    Object.keys(data.evidence).forEach(function(k){
      if (Object.prototype.hasOwnProperty.call(data.evidence, k)) evidenceById[k] = data.evidence[k];
    });
  }

  var stage = document.getElementById("causoryn-stage");
  var stageInner = document.getElementById("causoryn-stage-inner");
  var inspector = document.getElementById("causoryn-inspector");
  var searchEl = document.getElementById("causoryn-search");
  var langEl = document.getElementById("causoryn-lang-filter");
  var cycleOnlyEl = document.getElementById("causoryn-cycle-only");
  var hideTestsEl = document.getElementById("causoryn-hide-tests");
  var nodeEls = Array.prototype.slice.call(document.querySelectorAll(".arch-node"));
  var edgeEls = Array.prototype.slice.call(document.querySelectorAll(".arch-edge"));

  var scale = 1, tx = 0, ty = 0, dragging = false, startX = 0, startY = 0;
  function applyTransform() {
    if (!stageInner) return;
    stageInner.style.transform = "translate(" + Math.round(tx) + "px," + Math.round(ty) + "px) scale(" + scale.toFixed(3) + ")";
  }
  function fitCanvas() {
    if (!stage) return;
    var svg = document.getElementById("causoryn-arch-svg");
    if (!svg) return;
    var sw = Number(svg.getAttribute("width") || 1200);
    var sh = Number(svg.getAttribute("height") || 700);
    var cw = stage.clientWidth || 900;
    var ch = stage.clientHeight || 560;
    scale = Math.max(0.25, Math.min(1.1, Math.min((cw - 24) / sw, (ch - 24) / sh)));
    tx = Math.max(8, (cw - sw * scale) / 2);
    ty = 12;
    applyTransform();
  }
  var btnIn = document.getElementById("causoryn-zoom-in");
  var btnOut = document.getElementById("causoryn-zoom-out");
  var btnFit = document.getElementById("causoryn-zoom-fit");
  if (btnIn) btnIn.addEventListener("click", function(){ scale = Math.min(2.5, scale * 1.18); applyTransform(); });
  if (btnOut) btnOut.addEventListener("click", function(){ scale = Math.max(0.2, scale / 1.18); applyTransform(); });
  if (btnFit) btnFit.addEventListener("click", fitCanvas);

  if (stage) {
    stage.addEventListener("wheel", function(ev){
      ev.preventDefault();
      var factor = ev.deltaY < 0 ? 1.1 : 0.91;
      scale = Math.max(0.2, Math.min(2.5, scale * factor));
      applyTransform();
    }, { passive: false });
    stage.addEventListener("mousedown", function(ev){
      if (ev.target && ev.target.closest && ev.target.closest(".arch-node, .arch-edge")) return;
      dragging = true;
      startX = ev.clientX - tx;
      startY = ev.clientY - ty;
      stage.classList.add("is-panning");
    });
    window.addEventListener("mousemove", function(ev){
      if (!dragging) return;
      tx = ev.clientX - startX;
      ty = ev.clientY - startY;
      applyTransform();
    });
    window.addEventListener("mouseup", function(){
      dragging = false;
      stage.classList.remove("is-panning");
    });
  }

  function clearEl(el) {
    while (el.firstChild) el.removeChild(el.firstChild);
  }
  function mk(tag, cls, text) {
    var el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  }
  function appendEvidenceList(container, ids) {
    container.appendChild(mk("h3", "", "Source-Span Evidence (" + ids.length + ")"));
    if (!ids.length) {
      container.appendChild(mk("p", "muted", "No source-span evidence attached to this item."));
      return;
    }
    ids.forEach(function(eid){
      var ev = evidenceById[eid];
      if (!ev) return;
      var card = mk("div", "ev-card");
      var spanText = ev.span ? (ev.span.relativePath + ":" + ev.span.startLine + "-" + ev.span.endLine) : ev.id;
      card.appendChild(mk("div", "mono", spanText));
      card.appendChild(mk("div", "muted", ev.analyzerId + " (" + ev.kind + ")"));
      card.appendChild(mk("div", "", ev.rationale));
      container.appendChild(card);
    });
  }

  function clearSelection() {
    nodeEls.forEach(function(el){ el.classList.remove("is-selected", "is-dimmed"); });
    edgeEls.forEach(function(el){ el.classList.remove("is-selected", "is-dimmed"); });
  }

  function selectModule(modId) {
    var m = modById[modId];
    if (!m || !inspector) return;
    var neighbors = Object.create(null);
    neighbors[modId] = true;
    var relatedEdges = [];
    (data.edges || []).forEach(function(e){
      if (e.from === modId || e.to === modId) {
        neighbors[e.from] = true;
        neighbors[e.to] = true;
        relatedEdges.push(e);
      }
    });
    nodeEls.forEach(function(el){
      var id = el.getAttribute("data-module-id");
      el.classList.toggle("is-selected", id === modId);
      el.classList.toggle("is-dimmed", !neighbors[id]);
    });
    edgeEls.forEach(function(el){
      var f = el.getAttribute("data-from");
      var t = el.getAttribute("data-to");
      var hit = f === modId || t === modId;
      el.classList.toggle("is-selected", hit);
      el.classList.toggle("is-dimmed", !hit);
    });

    clearEl(inspector);
    var head = mk("div", "");
    head.appendChild(mk("h2", "", m.label));
    head.appendChild(mk("p", "mono muted", m.id + " · " + m.path));
    inspector.appendChild(head);

    var note = noteByModId[modId];
    if (note) {
      var noteBox = mk("div", "ev-card");
      noteBox.appendChild(mk("strong", "", "Host-LLM Summary"));
      noteBox.appendChild(mk("p", "", note.summary));
      if (note.responsibility) noteBox.appendChild(mk("p", "muted", "Responsibility: " + note.responsibility));
      inspector.appendChild(noteBox);
    }

    inspector.appendChild(
      mk("p", "muted", "Layer L" + m.layer + " · " + m.primaryLanguage + " · " + m.counts.files + " files · " + m.counts.totalSymbols + " symbols · fanIn " + m.fanIn + " / fanOut " + m.fanOut)
    );

    if (relatedEdges.length) {
      inspector.appendChild(mk("h3", "", "Connected Modules (" + relatedEdges.length + ")"));
      relatedEdges.forEach(function(e){
        var otherId = e.from === modId ? e.to : e.from;
        var dir = e.from === modId ? "→ " : "← ";
        var other = modById[otherId];
        var btn = mk("button", "ctrl-btn", dir + (other ? other.label : otherId) + " (×" + e.weight + ")");
        btn.type = "button";
        btn.style.margin = "3px 4px 3px 0";
        btn.addEventListener("click", function(){ selectModule(otherId); });
        inspector.appendChild(btn);
      });
    }

    if (m.keySymbols && m.keySymbols.length) {
      inspector.appendChild(mk("h3", "", "Key Symbols (" + m.keySymbols.length + ")"));
      m.keySymbols.forEach(function(s){
        var row = mk("div", "ev-card");
        row.appendChild(mk("div", "mono", s.kind + " :: " + s.qualifiedName));
        if (s.relativePath) row.appendChild(mk("div", "mono muted", s.relativePath + (s.startLine ? ":" + s.startLine : "")));
        inspector.appendChild(row);
      });
    }

    appendEvidenceList(inspector, m.evidenceIds || []);
    var resetBtn = mk("button", "ctrl-btn", "Reset Selection");
    resetBtn.type = "button";
    resetBtn.style.marginTop = "12px";
    resetBtn.addEventListener("click", function(){ clearSelection(); applyFilters(); });
    inspector.appendChild(resetBtn);
  }

  function selectEdge(edgeId) {
    var e = edgeById[edgeId];
    if (!e || !inspector) return;
    nodeEls.forEach(function(el){
      var id = el.getAttribute("data-module-id");
      el.classList.toggle("is-selected", id === e.from || id === e.to);
      el.classList.toggle("is-dimmed", id !== e.from && id !== e.to);
    });
    edgeEls.forEach(function(el){
      var hit = el.getAttribute("data-edge-id") === edgeId;
      el.classList.toggle("is-selected", hit);
      el.classList.toggle("is-dimmed", !hit);
    });
    clearEl(inspector);
    var src = modById[e.from];
    var dst = modById[e.to];
    inspector.appendChild(mk("h2", "", (src ? src.label : e.from) + " → " + (dst ? dst.label : e.to)));
    inspector.appendChild(mk("p", "muted", "Weight: " + e.weight + " · Resolution: " + e.resolution + (e.isCycle ? " · CYCLE" : "")));
    inspector.appendChild(mk("p", "mono muted", "Verified: " + e.resolutionCounts.verified + " · Heuristic: " + e.resolutionCounts.heuristic + " · Unresolved: " + e.resolutionCounts.unresolved));
    appendEvidenceList(inspector, e.evidenceIds || []);
  }

  nodeEls.forEach(function(el){
    var id = el.getAttribute("data-module-id");
    el.addEventListener("click", function(){ if (id) selectModule(id); });
    el.addEventListener("keydown", function(ev){ if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); if (id) selectModule(id); } });
  });
  edgeEls.forEach(function(el){
    var id = el.getAttribute("data-edge-id");
    el.addEventListener("click", function(){ if (id) selectEdge(id); });
    el.addEventListener("keydown", function(ev){ if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); if (id) selectEdge(id); } });
  });

  function applyFilters() {
    var q = (searchEl && searchEl.value || "").trim().toLowerCase();
    var lang = langEl ? langEl.value : "";
    var cycleOnly = !!(cycleOnlyEl && cycleOnlyEl.checked);
    var hideTests = !!(hideTestsEl && hideTestsEl.checked);
    var visible = Object.create(null);

    nodeEls.forEach(function(el){
      var id = el.getAttribute("data-module-id") || "";
      var m = modById[id];
      var note = noteByModId[id];
      var ok = true;
      if (lang && el.getAttribute("data-language") !== lang) ok = false;
      if (cycleOnly && el.getAttribute("data-cycle") !== "true") ok = false;
      if (hideTests && el.getAttribute("data-test") === "true") ok = false;
      if (ok && q && m) {
        var hay = (m.label + " " + m.path + " " + m.group + " " + (note ? note.summary : "") + " " + (m.keySymbols || []).map(function(s){ return s.qualifiedName; }).join(" ")).toLowerCase();
        if (hay.indexOf(q) === -1) ok = false;
      }
      el.classList.remove("is-selected");
      el.classList.toggle("is-dimmed", !ok);
      if (ok) visible[id] = true;
    });
    edgeEls.forEach(function(el){
      var f = el.getAttribute("data-from") || "";
      var t = el.getAttribute("data-to") || "";
      var ok = !!(visible[f] && visible[t]);
      if (cycleOnly && el.getAttribute("data-cycle") !== "true") ok = false;
      el.classList.remove("is-selected");
      el.classList.toggle("is-dimmed", !ok);
    });
  }

  if (searchEl) searchEl.addEventListener("input", applyFilters);
  if (langEl) langEl.addEventListener("change", applyFilters);
  if (cycleOnlyEl) cycleOnlyEl.addEventListener("change", applyFilters);
  if (hideTestsEl) hideTestsEl.addEventListener("change", applyFilters);

  var copyBtn = document.getElementById("causoryn-copy-mmd");
  var mmdPre = document.getElementById("causoryn-mmd-source");
  if (copyBtn && mmdPre) {
    copyBtn.addEventListener("click", function(){
      var txt = mmdPre.textContent || "";
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(txt).then(function(){
          copyBtn.textContent = "Copied!";
          setTimeout(function(){ copyBtn.textContent = "Copy Mermaid"; }, 1600);
        });
      }
    });
  }

  var jumpBtns = Array.prototype.slice.call(document.querySelectorAll("[data-jump-module]"));
  var mapRadio = document.getElementById("tab-map");
  jumpBtns.forEach(function(btn){
    btn.addEventListener("click", function(){
      var mid = btn.getAttribute("data-jump-module");
      if (mapRadio) mapRadio.checked = true;
      if (mid) selectModule(mid);
    });
  });

  fitCanvas();
})();`;

function buildInteractiveArchitectureCsp(scriptBody: string): string {
  const scriptSha256 = createHash("sha256").update(scriptBody, "utf8").digest("base64");
  return `default-src 'none'; script-src 'sha256-${scriptSha256}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`;
}

/**
 * Deterministic SHA-256 CSP for the single-file offline interactive HTML portal.
 */
export const ARCHITECTURE_INTERACTIVE_CSP =
  buildInteractiveArchitectureCsp(INTERACTIVE_PORTAL_JS);
