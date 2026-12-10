// graph_builder.go — budgeted node/edge/warning accumulator, CONTAINS emission,
// canonical sorting, and final Result construction.
package analyze

import (
	"fmt"
	"go/token"
	"path"
	"sort"
	"strings"
)

// graphBuilder collects nodes, edges, and warnings for one Analyze run.
// Every admitted node, edge, evidence record, and warning is charged at its
// serialized size against MaxResponseBytes; once the budget is spent nothing
// more is admitted (edges never dangle).
type graphBuilder struct {
	fset               *token.FileSet
	sizeBudget         *responseBudget
	nodeSet            map[string]Node
	edgeSet            map[string]int
	edges              []Edge
	edgeEvidenceKeys   []map[string]struct{}
	warnings           []string
	warningsSuppressed bool
}

func newGraphBuilder(fset *token.FileSet) *graphBuilder {
	return &graphBuilder{
		fset:       fset,
		sizeBudget: &responseBudget{},
		nodeSet:    map[string]Node{},
		edgeSet:    map[string]int{},
	}
}

func (gb *graphBuilder) addNode(n Node) NodeRef {
	ref := NodeRef{Kind: n.Kind, QualifiedName: n.QualifiedName, RelativePath: n.RelativePath}
	key := nodeKey(ref)
	if existing, exists := gb.nodeSet[key]; !exists {
		cost := jsonSize(n) + 1
		if n.Kind == "File" {
			// One File node per file (bounded by MaxFileCount): always admitted.
			gb.sizeBudget.used += cost
		} else if !gb.sizeBudget.charge(cost) {
			return ref
		}
		gb.nodeSet[key] = n
	} else if n.Span != nil {
		existing.Span = widenSpan(existing.Span, n.Span)
		mergeCyclomatic(existing.Attributes, n.Attributes)
		gb.nodeSet[key] = existing
	}
	return ref
}

// nodeSpan — 1-based lines of a declaration's Pos() and End() (the doc
// comment is outside the declaration node, so it is not included).
func (gb *graphBuilder) nodeSpan(from, to token.Pos) *NodeSpan {
	return &NodeSpan{StartLine: gb.fset.Position(from).Line, EndLine: gb.fset.Position(to).Line}
}

func (gb *graphBuilder) fileRef(ctx *fileCtx) NodeRef {
	return gb.addNode(Node{
		Kind:          "File",
		QualifiedName: ctx.relativePath,
		Language:      "go",
		RelativePath:  ctx.relativePath,
		Attributes:    map[string]any{"sourceHash": ctx.hash},
	})
}

func (gb *graphBuilder) ensureNodeRef(ref NodeRef) {
	key := nodeKey(ref)
	if _, exists := gb.nodeSet[key]; !exists {
		gb.addNode(Node{Kind: ref.Kind, QualifiedName: ref.QualifiedName, Language: "go", RelativePath: ref.RelativePath, Attributes: map[string]any{}})
	}
}

func (gb *graphBuilder) funcRef(fi *funcInfo) NodeRef {
	attributes := map[string]any{}
	if cyclomatic := fi.cyclomatic(); cyclomatic > 0 {
		attributes["cyclomatic"] = cyclomatic // absent for a declaration without a body
	}
	if fi.testCandidate != "" {
		// Shaped like a test, but the runner may not collect it (see buildctx.go): not a Test node.
		attributes["goTestCandidate"] = fi.testCandidate
	}
	return gb.addNode(Node{Kind: funcKind(fi), QualifiedName: fi.qname, Language: "go", RelativePath: fi.file.relativePath, Span: gb.nodeSpan(fi.decl.Pos(), fi.decl.End()), Attributes: attributes})
}

func (gb *graphBuilder) typeRef(ti *typeInfo) NodeRef {
	return gb.addNode(Node{Kind: ti.kind, QualifiedName: ti.qname, Language: "go", RelativePath: ti.file.relativePath, Span: gb.nodeSpan(ti.spec.Pos(), ti.spec.End()), Attributes: map[string]any{}})
}

func (gb *graphBuilder) declSpan(ctx *fileCtx, from, to token.Pos) *Span {
	start := gb.fset.Position(from)
	end := gb.fset.Position(to)
	return &Span{
		RelativePath: ctx.relativePath,
		StartLine:    start.Line,
		EndLine:      end.Line,
		SourceHash:   ctx.hash,
	}
}

// addEdge deduplicates edges and merges evidence records in linear time:
// each edge keeps the set of its evidence keys, so every evidence record is
// marshalled once instead of re-marshalling the edge's whole list.
func (gb *graphBuilder) addEdge(e Edge) {
	gb.addEdgeKeyed(e, nil)
}

// addEdgeKeyed is addEdge with the canonical evidence keys of e.Evidence
// already computed (evKeys[i] is evidenceKey(e.Evidence[i])); nil computes
// them. One IMPORTS spec fans out to several edges that share one evidence
// record, so its key is computed once instead of once per edge.
func (gb *graphBuilder) addEdgeKeyed(e Edge, evKeys []string) {
	if e.Resolution == ResolutionVerified && e.Kind != EdgeContains && neverBuiltFile(e.From.RelativePath) {
		e, evKeys = capNeverBuilt(e), nil
	}
	keyOf := func(i int) string {
		if evKeys != nil {
			return evKeys[i]
		}
		return evidenceKey(e.Evidence[i])
	}
	key := edgeKey(e)
	if idx, ok := gb.edgeSet[key]; ok {
		seen := gb.edgeEvidenceKeys[idx]
		for i, ev := range e.Evidence {
			evKey := keyOf(i)
			if _, duplicate := seen[evKey]; duplicate {
				continue
			}
			if !gb.sizeBudget.charge(evidenceCost(evKey)) {
				return // the edge keeps the evidence it already has
			}
			seen[evKey] = struct{}{}
			gb.edges[idx].Evidence = append(gb.edges[idx].Evidence, ev)
		}
		return
	}
	if gb.sizeBudget.exceeded {
		return
	}
	gb.ensureNodeRef(e.From)
	gb.ensureNodeRef(e.To)
	if _, ok := gb.nodeSet[nodeKey(e.From)]; !ok {
		return // endpoint not admitted: no dangling edge
	}
	if _, ok := gb.nodeSet[nodeKey(e.To)]; !ok {
		return
	}
	cost := jsonSize(Edge{Kind: e.Kind, From: e.From, To: e.To, Resolution: e.Resolution, Ambiguity: e.Ambiguity}) + 1
	seen := make(map[string]struct{}, len(e.Evidence))
	for i := range e.Evidence {
		evKey := keyOf(i)
		seen[evKey] = struct{}{}
		cost += evidenceCost(evKey)
	}
	if !gb.sizeBudget.charge(cost) {
		return
	}
	gb.edgeSet[key] = len(gb.edges)
	gb.edges = append(gb.edges, e)
	gb.edgeEvidenceKeys = append(gb.edgeEvidenceKeys, seen)
}

func (gb *graphBuilder) addWarning(message string) {
	if !gb.sizeBudget.charge(jsonSize(message) + 1) {
		if !gb.warningsSuppressed {
			gb.warningsSuppressed = true
			gb.warnings = append(gb.warnings, "further warnings were not emitted: the response size budget was reached")
		}
		return
	}
	gb.warnings = append(gb.warnings, message)
}

// emitContainsEdges — Phase 5: File → üst-düzey bildirimler; Class/Interface/Type → metotları.
func (gb *graphBuilder) emitContainsEdges(funcs []*funcInfo, types []*typeInfo, typeIndex map[pkgKey]map[string]*typeInfo) {
	for _, fi := range funcs {
		ref := gb.funcRef(fi)
		gb.addEdge(Edge{
			Kind:       EdgeContains,
			From:       gb.fileRef(fi.file),
			To:         ref,
			Resolution: ResolutionVerified,
			Evidence: []Evidence{{
				Kind:            EvidenceKindAstSpan,
				Span:            gb.declSpan(fi.file, fi.decl.Pos(), fi.decl.End()),
				AnalyzerID:      AnalyzerID,
				AnalyzerVersion: AnalyzerVersion,
				Rationale: fmt.Sprintf(
					"CONTAINS: %s contains the '%s' declaration (go/ast declaration range).",
					fi.file.relativePath, fi.qname,
				),
			}},
		})
		if fi.recv != "" {
			if ti, ok := typeIndex[fi.pkgKey][fi.recv]; ok {
				gb.addEdge(Edge{
					Kind:       EdgeContains,
					From:       gb.typeRef(ti),
					To:         ref,
					Resolution: ResolutionVerified,
					Evidence: []Evidence{{
						Kind:            EvidenceKindAstSpan,
						Span:            gb.declSpan(fi.file, fi.decl.Pos(), fi.decl.End()),
						AnalyzerID:      AnalyzerID,
						AnalyzerVersion: AnalyzerVersion,
						Rationale: fmt.Sprintf(
							"CONTAINS: %s contains the '%s' method (go/ast receiver match).",
							ti.qname, fi.qname,
						),
					}},
				})
			}
		}
	}
	for _, ti := range types {
		gb.addEdge(Edge{
			Kind:       EdgeContains,
			From:       gb.fileRef(ti.file),
			To:         gb.typeRef(ti),
			Resolution: ResolutionVerified,
			Evidence: []Evidence{{
				Kind:            EvidenceKindAstSpan,
				Span:            gb.declSpan(ti.file, ti.spec.Pos(), ti.spec.End()),
				AnalyzerID:      AnalyzerID,
				AnalyzerVersion: AnalyzerVersion,
				Rationale: fmt.Sprintf(
					"CONTAINS: %s contains the '%s' declaration (go/ast type spec range).",
					ti.file.relativePath, ti.qname,
				),
			}},
		})
	}
}

// finalizeResult — Phase 7: canonical sorting, node budget enforcement, and evidence deduplication.
func (gb *graphBuilder) finalizeResult(diagnostics []Diagnostic, budget int) Result {
	nodes := make([]Node, 0, len(gb.nodeSet))
	for _, n := range gb.nodeSet {
		nodes = append(nodes, n)
	}
	sortNodes(nodes)
	edges := gb.edges
	if len(nodes) > budget {
		kept := make(map[string]bool, budget)
		for _, n := range nodes[:budget] {
			kept[nodeKey(NodeRef{Kind: n.Kind, QualifiedName: n.QualifiedName, RelativePath: n.RelativePath})] = true
		}
		droppedEdges := 0
		trimmed := edges[:0]
		for _, e := range edges {
			if kept[nodeKey(e.From)] && kept[nodeKey(e.To)] {
				trimmed = append(trimmed, e)
			} else {
				droppedEdges++
			}
		}
		edges = trimmed
		diagnostics = append(diagnostics, Diagnostic{
			RelativePath: "",
			Code:         "RESPONSE_TRUNCATED",
			Message: fmt.Sprintf(
				"response node budget (%d) exceeded; %d nodes emitted, %d edges with unemitted endpoints dropped (no dangling edges)",
				budget, budget, droppedEdges,
			),
			Line: 0,
		})
		nodes = nodes[:budget]
	}
	sortEdges(edges)

	evidenceSet := map[string]bool{}
	var keyed []keyedEvidence
	for _, e := range edges {
		for _, ev := range e.Evidence {
			key := evidenceKey(ev)
			if !evidenceSet[key] {
				evidenceSet[key] = true
				keyed = append(keyed, keyedEvidence{key: key, evidence: ev})
			}
		}
	}
	evidence := sortedEvidence(keyed)

	verified := 0
	for _, e := range edges {
		if e.Resolution == ResolutionVerified {
			verified++
		}
	}
	coverage := 1.0
	if len(edges) > 0 {
		coverage = round4(float64(verified) / float64(len(edges)))
	}

	warnings := gb.warnings
	state := "ready"
	if len(diagnostics) > 0 || len(warnings) > 0 {
		state = "partial"
	}
	if warnings == nil {
		warnings = []string{}
	}
	if diagnostics == nil {
		diagnostics = []Diagnostic{}
	}

	return Result{
		State:         state,
		CoverageRatio: coverage,
		Warnings:      warnings,
		Diagnostics:   diagnostics,
		Nodes:         nodes,
		Edges:         edges,
		Evidence:      evidence,
	}
}

func nodeSortKey(n Node) string {
	return n.Kind + "\x00" + n.QualifiedName + "\x00" + n.RelativePath
}

func sortNodes(nodes []Node) {
	sort.Slice(nodes, func(i, j int) bool {
		return nodeSortKey(nodes[i]) < nodeSortKey(nodes[j])
	})
}

func edgeSortKey(e Edge) string {
	return e.Kind + "\x00" + nodeKey(e.From) + "\x00" + nodeKey(e.To)
}

func sortEdges(edges []Edge) {
	sort.Slice(edges, func(i, j int) bool {
		return edgeSortKey(edges[i]) < edgeSortKey(edges[j])
	})
}

// neverBuiltFile — go/build never compiles a file whose name starts with `_` or `.`
// (`matchFile`), in any configuration.
func neverBuiltFile(relativePath string) bool {
	base := path.Base(strings.ReplaceAll(relativePath, "\\", "/"))
	return base != "" && (base[0] == '_' || base[0] == '.')
}

// capNeverBuilt — a fact whose source file the go tool never compiles is at most
// `heuristic` (a gate term cannot express it: the target may be as ungated as the source).
func capNeverBuilt(e Edge) Edge {
	reason := "the source file '" + boundName(e.From.RelativePath) + "' is never compiled (go/build ignores file names that start with '_' or '.'); the fact holds only if the file is renamed (heuristic)."
	capped := e
	capped.Resolution = ResolutionHeuristic
	capped.Ambiguity = &Ambiguity{Candidates: []string{boundName(e.To.QualifiedName)}, Reason: reason}
	capped.Evidence = make([]Evidence, len(e.Evidence))
	for i, ev := range e.Evidence {
		ev.Rationale = ev.Rationale + " " + reason
		capped.Evidence[i] = ev
	}
	return capped
}
