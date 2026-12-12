// calls.go — call expression collection, classification, candidate caching, and CALLS edge emission.
package analyze

import (
	"fmt"
	"go/ast"
	"go/token"
)

// callTarget — tek çağrı ifadesinin çözümleme kararı.
type callTarget struct {
	ref        NodeRef
	resolution string
	ambiguity  *Ambiguity
	rationale  string
	// also — further targets of the same fact: a name that several files of one
	// package declare under build constraints may reach any of them, so each
	// candidate gets its own edge (all `heuristic`, all listing every candidate).
	also []NodeRef
	// nil (skip): builtin vb. — kenar üretilmez.
}

// refs — the primary target and the further candidates.
func (t *callTarget) refs() []NodeRef {
	return append([]NodeRef{t.ref}, t.also...)
}

func resolveAndAddCallEdge(actx *analysisContext, fi *funcInfo, call *ast.CallExpr) {
	target := classifyExpr(actx, fi, call.Fun)
	if target == nil {
		return
	}
	span := actx.declSpan(fi.file, call.Pos(), call.End())
	evidence := []Evidence{{
		Kind:            EvidenceKindAstSpan,
		Span:            span,
		AnalyzerID:      AnalyzerID,
		AnalyzerVersion: AnalyzerVersion,
		Rationale:       target.rationale,
	}}
	for _, to := range target.refs() {
		actx.addEdge(Edge{
			Kind:       EdgeCalls,
			From:       NodeRef{Kind: funcKind(fi), QualifiedName: fi.qname, RelativePath: fi.file.relativePath},
			To:         to,
			Resolution: target.resolution,
			Evidence:   evidence,
			Ambiguity:  target.ambiguity,
		})
	}
	addTestsEdge(actx, fi, target, span)
}

// addTestsEdge — a Test that calls an in-workspace Function or Method also
// TESTS it (TypeScript adapter convention). The edge keeps the resolution and
// ambiguity of the CALLS edge: without go/types a heuristic call is a heuristic
// TESTS edge. UnknownExternal targets and other Test nodes get no TESTS edge.
func addTestsEdge(actx *analysisContext, fi *funcInfo, target *callTarget, span *Span) {
	if !fi.isTest {
		return
	}
	for _, to := range target.refs() {
		if to.Kind != "Function" && to.Kind != "Method" {
			continue
		}
		actx.addEdge(Edge{
			Kind:       EdgeTests,
			From:       NodeRef{Kind: "Test", QualifiedName: fi.qname, RelativePath: fi.file.relativePath},
			To:         to,
			Resolution: target.resolution,
			Evidence: []Evidence{{
				Kind:            EvidenceKindAstSpan,
				Span:            span,
				AnalyzerID:      AnalyzerID,
				AnalyzerVersion: AnalyzerVersion,
				Rationale: fmt.Sprintf(
					"TESTS: call expression in test %s was resolved to %s with the resolution of its CALLS edge (%s).",
					fi.qname, to.QualifiedName, target.resolution,
				),
			}},
			Ambiguity: target.ambiguity,
		})
	}
}

func formatCandidateLabels(candidates []*funcInfo) []string {
	qnameCount := map[string]int{}
	for _, c := range candidates {
		qnameCount[c.qname]++
	}
	labels := make([]string, 0, len(candidates))
	for _, c := range candidates {
		if qnameCount[c.qname] > 1 {
			labels = append(labels, fmt.Sprintf("%s (%s)", c.qname, c.file.relativePath))
		} else {
			labels = append(labels, c.qname)
		}
	}
	sortStrings(labels)
	return labels
}

// methodCandidateList — the capped label list of every method named name. It
// is built once per name (methodsByName is fixed during the call pass) and
// shared by every call of that name.
func (actx *analysisContext) methodCandidateList(name string) candidateList {
	if list, ok := actx.methodCandidates[name]; ok {
		return list
	}
	list := capCandidates(formatCandidateLabels(actx.methodsByName[name]))
	if actx.methodCandidates == nil {
		actx.methodCandidates = map[string]candidateList{}
	}
	actx.methodCandidates[name] = list
	return list
}

// ifaceCandidateList — the capped "<Interface>.<method>" list of every
// interface that declares a method named name, built once per name. The
// interface names are sorted before the method suffix is added.
func (actx *analysisContext) ifaceCandidateList(name string) candidateList {
	if list, ok := actx.ifaceCandidates[name]; ok {
		return list
	}
	sorted := append([]string(nil), actx.ifaceMethods[name]...)
	sortStrings(sorted)
	member := "." + boundName(name)
	candidates := make([]string, 0, len(sorted))
	for _, ifaceQname := range sorted {
		candidates = append(candidates, ifaceQname+member)
	}
	list := capCandidates(candidates)
	if actx.ifaceCandidates == nil {
		actx.ifaceCandidates = map[string]candidateList{}
	}
	actx.ifaceCandidates[name] = list
	return list
}

// classifyExpr — Fun ifadesini resolution tablosuna göre çözer; nil → skip.
func classifyExpr(
	actx *analysisContext,
	fi *funcInfo,
	expr ast.Expr,
) *callTarget {
	return classifyExprWithMode(actx, fi, expr, false)
}

func classifyExprWithMode(
	actx *analysisContext,
	fi *funcInfo,
	expr ast.Expr,
	handler bool,
) *callTarget {
	switch fun := expr.(type) {
	case *ast.ParenExpr:
		return classifyExprWithMode(actx, fi, fun.X, handler)
	case *ast.Ident:
		return classifyIdent(actx, fi, fun, "CALLS", handler)
	case *ast.IndexExpr:
		return classifyGenericExpr(actx, fi, expr, fun.X, 1, handler)
	case *ast.IndexListExpr:
		return classifyGenericExpr(actx, fi, expr, fun.X, len(fun.Indices), handler)
	case *ast.SelectorExpr:
		return classifySelectorExpr(actx, fi, expr, fun, 0, handler)
	default:
		// FuncLit çağrısı vb.
		text := sourceText(actx.fset, fi.file, expr)
		return &callTarget{
			ref:        NodeRef{Kind: "UnknownExternal", QualifiedName: text},
			resolution: ResolutionUnresolved,
			rationale: fmt.Sprintf(
				"CALLS: '%s' uses an expression pattern that is not resolved yet; no fabricated target was produced (unresolved).",
				text,
			),
		}
	}
}

// classifyGenericExpr resolves an explicit generic instantiation call
// (`Identity[int](1)`, `Pair[string, int](...)`, `shared.Map[int, string](...)`).
// Non-generic index expressions (`handlers[0]()`) stay unresolved with their full text.
func classifyGenericExpr(
	actx *analysisContext,
	fi *funcInfo,
	fullExpr ast.Expr,
	baseExpr ast.Expr,
	minTypeArgs int,
	handler bool,
) *callTarget {
	baseExpr = ast.Unparen(baseExpr)
	switch base := baseExpr.(type) {
	case *ast.Ident:
		if fi.file.boundLocally(base) {
			text := sourceText(actx.fset, fi.file, fullExpr)
			return &callTarget{
				ref:        NodeRef{Kind: "UnknownExternal", QualifiedName: text},
				resolution: ResolutionUnresolved,
				rationale: fmt.Sprintf(
					"CALLS: '%s' is bound by a local declaration that hides any package-level generic symbol (unresolved).",
					text,
				),
			}
		}
		if decls := filterGenericFuncs(actx.pkgFuncs[fi.pkgKey][base.Name], minTypeArgs); len(decls) > 0 {
			how := fmt.Sprintf("resolved with go/ast to a generic function defined in package '%s' in the same directory", fi.file.pkgNameText)
			return funcDeclsTarget(fi, decls, "CALLS", how)
		}
		if !handler && isDeclaredType(actx, fi.pkgKey, base.Name, minTypeArgs, false) {
			return nil
		}
		if target, handled := resolveDotImportCall(actx, fi, base.Name, "CALLS", handler, minTypeArgs); handled {
			return target
		}
		text := sourceText(actx.fset, fi.file, fullExpr)
		return &callTarget{
			ref:        NodeRef{Kind: "UnknownExternal", QualifiedName: text},
			resolution: ResolutionUnresolved,
			rationale: fmt.Sprintf(
				"CALLS: '%s' did not match any defined generic function; no fabricated target was produced (unresolved).",
				text,
			),
		}
	case *ast.SelectorExpr:
		return classifySelectorExpr(actx, fi, fullExpr, base, minTypeArgs, handler)
	default:
		text := sourceText(actx.fset, fi.file, fullExpr)
		return &callTarget{
			ref:        NodeRef{Kind: "UnknownExternal", QualifiedName: text},
			resolution: ResolutionUnresolved,
			rationale: fmt.Sprintf(
				"CALLS: '%s' uses an expression pattern that is not resolved yet; no fabricated target was produced (unresolved).",
				text,
			),
		}
	}
}

func classifySelectorExpr(
	actx *analysisContext,
	fi *funcInfo,
	fullExpr ast.Expr,
	fun *ast.SelectorExpr,
	minTypeArgs int,
	handler bool,
) *callTarget {
	selName := fun.Sel.Name
	// Call text is bounded before it is used as a name or quoted anywhere.
	text := sourceText(actx.fset, fi.file, fullExpr)
	// (a) Doğrudan paket nitelikli çağrı (pkgAlias.Func): import tablosundan çöz.
	if directX, isDirect := fun.X.(*ast.Ident); isDirect && !fi.file.boundLocally(directX) {
		if imp, ok := fi.file.imports[directX.Name]; ok {
			return resolveImportedSelectorCall(actx, fi, imp, selName, text, minTypeArgs, handler)
		}
	}
	if minTypeArgs > 0 {
		// Go methods cannot declare their own type parameters; an indexed selector
		// whose base is not an imported package is indexing a field/value, not a
		// generic method call.
		return &callTarget{
			ref:        NodeRef{Kind: "UnknownExternal", QualifiedName: text},
			resolution: ResolutionUnresolved,
			rationale: fmt.Sprintf(
				"CALLS: '%s' did not match any imported generic function; no fabricated target was produced (unresolved).",
				text,
			),
		}
	}

	// Zincirli ifadelerde (s.repo.FindAll, json.NewEncoder(w).Encode) sol-temel ident'e inilir.
	var x *ast.Ident
	base := ast.Expr(fun.X)
	for base != nil {
		switch v := base.(type) {
		case *ast.Ident:
			x = v
			base = nil
		case *ast.SelectorExpr:
			base = v.X
		case *ast.ParenExpr:
			base = v.X
		case *ast.CallExpr:
			base = v.Fun
		default:
			base = nil
		}
	}
	if x != nil {
		// (c) Zincirli import çağrısı (örn. json.NewEncoder(w).Encode) → heuristic + UnknownExternal.
		if _, ok := fi.file.imports[x.Name]; ok && !fi.file.boundLocally(x) {
			return &callTarget{
				ref:        NodeRef{Kind: "UnknownExternal", QualifiedName: text},
				resolution: ResolutionHeuristic,
				ambiguity: &Ambiguity{
					Candidates: []string{text},
					Reason: fmt.Sprintf(
						"package call outside the analysis set ('%s'); the call text is represented on UnknownExternal (heuristic).",
						boundName(x.Name),
					),
				},
				rationale: fmt.Sprintf(
					"CALLS: %s → %s; package call outside the analysis set, the call text is represented on UnknownExternal (heuristic).",
					fi.qname, text,
				),
			}
		}
		// (d) Yerel değişken/parametre alıcısı → metot adı kuralı.
		if candidates := actx.methodsByName[selName]; len(candidates) == 1 {
			only := candidates[0]
			return &callTarget{
				ref:        NodeRef{Kind: "Method", QualifiedName: only.qname, RelativePath: only.file.relativePath},
				resolution: ResolutionHeuristic,
				ambiguity: &Ambiguity{
					Candidates: []string{only.qname},
					Reason:     "unique method name rule; the receiver type cannot be verified without go/types (heuristic).",
				},
				rationale: fmt.Sprintf(
					"CALLS: %s → %s; unique method name rule (heuristic — the receiver type cannot be verified without go/types).",
					fi.qname, only.qname,
				),
			}
		} else if len(candidates) > 1 {
			names := actx.methodCandidateList(selName)
			return &callTarget{
				ref:        NodeRef{Kind: "UnknownExternal", QualifiedName: text},
				resolution: ResolutionUnresolved,
				ambiguity:  names.ambiguity("the method name was found on multiple types in the analysis set; the ambiguity could not be resolved (unresolved)."),
				rationale: fmt.Sprintf(
					"CALLS: '%s' matched multiple candidate methods (%d candidates); no fabricated target was produced (unresolved).",
					text, names.total,
				),
			}
		}
		// (e) Arayüz metodu adı → heuristic + UnknownExternal.
		if len(actx.ifaceMethods[selName]) > 0 {
			candidates := actx.ifaceCandidateList(selName)
			return &callTarget{
				ref:        NodeRef{Kind: "UnknownExternal", QualifiedName: text},
				resolution: ResolutionHeuristic,
				ambiguity:  candidates.ambiguity("the interface method name was found in the analysis set; the concrete implementation cannot be resolved without go/types (heuristic)."),
				rationale: fmt.Sprintf(
					"CALLS: %s → %s; the interface method name was found in the analysis set, the concrete implementation cannot be resolved (heuristic).",
					fi.qname, text,
				),
			}
		}
		// (f) Hiç eşleşme yok.
		return &callTarget{
			ref:        NodeRef{Kind: "UnknownExternal", QualifiedName: text},
			resolution: ResolutionUnresolved,
			rationale: fmt.Sprintf(
				"CALLS: '%s' did not match any defined symbol; no fabricated target was produced (unresolved).",
				text,
			),
		}
	}
	// X ident değil (zincirli çağrı vb.).
	return &callTarget{
		ref:        NodeRef{Kind: "UnknownExternal", QualifiedName: text},
		resolution: ResolutionUnresolved,
		rationale: fmt.Sprintf(
			"CALLS: '%s' chained expression could not be resolved; no fabricated target was produced (unresolved).",
			text,
		),
	}
}

// quotedTextSpan — the byte range of the source text that resolving the call
// can quote: the callee expression, or for a route registration its handler
// expression (identifiers and inline func literal handlers quote none).
func quotedTextSpan(fset *token.FileSet, content string, call *ast.CallExpr, match *routeMatch) (spanKey, bool) {
	target := call.Fun
	if match != nil {
		if _, isLit := match.handler.(*ast.FuncLit); isLit {
			return spanKey{}, false
		}
		target = match.handler
	}
	if _, isIdent := target.(*ast.Ident); isIdent {
		return spanKey{}, false
	}
	return exprSpan(fset, content, target)
}

func collectCallExprs(body *ast.BlockStmt) []*ast.CallExpr {
	var calls []*ast.CallExpr
	ast.Inspect(body, func(n ast.Node) bool {
		if call, ok := n.(*ast.CallExpr); ok {
			calls = append(calls, call)
		}
		return true
	})
	return calls
}

// classifyIdent — a bare identifier that is called (CALLS) or passed as a route
// handler (ROUTES_TO). kind is the edge kind quoted in the rationale.
//
// The identifier is first looked up in the scopes of its own file (go/parser
// object resolution, the scopes of the language specification, "Declarations
// and scope"): a parameter, named result, local variable or constant, `for` /
// `if` / `switch` / `select` binding, local type or type parameter hides every
// package-level function of that name, so such a call is a call of a function
// value or a conversion and never a call of the package function. Otherwise the
// top-level functions of the package that carry the name decide (see
// funcDeclsTarget), a package-level function hiding a predeclared builtin.
func classifyIdent(actx *analysisContext, fi *funcInfo, id *ast.Ident, kind string, handler bool) *callTarget {
	if fi.file.boundLocally(id) {
		name := boundExprText(id.Name)
		return &callTarget{
			ref:        NodeRef{Kind: "UnknownExternal", QualifiedName: name},
			resolution: ResolutionUnresolved,
			rationale: fmt.Sprintf(
				"%s: '%s' is bound by a local declaration (parameter, named result, variable, local type or type parameter) that hides the package-level name; it is a function value or a conversion (unresolved).",
				kind, name,
			),
		}
	}
	if decls := actx.pkgFuncs[fi.pkgKey][id.Name]; len(decls) > 0 {
		how := fmt.Sprintf("resolved with go/ast to a function defined in package '%s' in the same directory", fi.file.pkgNameText)
		if kind == "ROUTES_TO" {
			how = fmt.Sprintf("%s is a handler function defined in package '%s' in the same directory (go/ast", decls[0].qname, fi.file.pkgNameText)
		}
		return funcDeclsTarget(fi, decls, kind, how)
	}
	if !handler && isDeclaredType(actx, fi.pkgKey, id.Name, 0, false) {
		return nil
	}
	if target, handled := resolveDotImportCall(actx, fi, id.Name, kind, handler, 0); handled {
		return target
	}
	if goBuiltins[id.Name] && !handler {
		return nil
	}
	name := boundExprText(id.Name)
	rationale := fmt.Sprintf("%s: '%s' did not match any defined symbol; no fabricated target was produced (unresolved).", kind, name)
	if handler {
		rationale = fmt.Sprintf("ROUTES_TO: handler name '%s' did not match any defined symbol (unresolved).", name)
	}
	return &callTarget{
		ref:        NodeRef{Kind: "UnknownExternal", QualifiedName: name},
		resolution: ResolutionUnresolved,
		rationale:  rationale,
	}
}

// funcDeclsTarget — the decision for a name that the top-level functions decls
// of one package declare. The declarations whose file name suffix excludes the
// calling file's (a `_windows.go` declaration for a `_linux.go` caller) are not
// competitors. A single remaining declaration whose file's build-constraint terms
// are a subset of the calling file's (gateset.go: it exists wherever the caller
// exists; an ungated file has none) is `verified`. Every other case is
// `heuristic`: the declaring file depends on a constraint the calling file does
// not carry, or several files declare the name (only possible under build
// constraints), in which case every declaration is a candidate and each one gets
// an edge.
func funcDeclsTarget(fi *funcInfo, decls []*funcInfo, kind, how string) *callTarget {
	var competing []*funcInfo
	for _, d := range decls {
		if !gateExcludes(fi.file, d.file) {
			competing = append(competing, d)
		}
	}
	if len(competing) > 0 {
		decls = competing
	}
	first := decls[0]
	ref := func(d *funcInfo) NodeRef {
		return NodeRef{Kind: funcKind(d), QualifiedName: d.qname, RelativePath: d.file.relativePath}
	}
	covered := gateCovers(fi.file, first.file)
	if len(decls) == 1 && covered {
		rationale := fmt.Sprintf("%s: %s → %s; %s (verified).", kind, fi.qname, first.qname, how)
		if kind == "ROUTES_TO" {
			rationale = fmt.Sprintf("ROUTES_TO: %s, verified).", how)
		}
		if len(first.file.gate.terms) > 0 {
			rationale = rationale[:len(rationale)-len(" (verified).")] + "; the declaring file's build constraints are among the calling file's (verified)."
		}
		return &callTarget{ref: ref(first), resolution: ResolutionVerified, rationale: rationale}
	}
	candidates := capCandidates(formatCandidateLabels(decls))
	reason := ""
	if len(decls) > 1 {
		reason = fmt.Sprintf("the name '%s' is declared %d times in the package (files that depend on the build configuration); the build context that selects one is not known (heuristic).", boundName(first.name), len(decls))
	} else {
		reason = fmt.Sprintf("the declaring file '%s' depends on the build constraint %s that the calling file '%s' does not carry; the build context is not known (heuristic).", boundName(first.file.relativePath), gateWhy(fi.file, first.file), boundName(fi.file.relativePath))
	}
	target := &callTarget{
		ref:        ref(first),
		resolution: ResolutionHeuristic,
		ambiguity:  candidates.ambiguity(reason),
		rationale:  fmt.Sprintf("%s: %s → %s; function of package '%s'; %s", kind, fi.qname, first.qname, first.file.pkgNameText, reason),
	}
	for _, d := range decls[1:] {
		target.also = append(target.also, ref(d))
	}
	return target
}
