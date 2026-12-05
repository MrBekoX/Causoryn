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
	// nil (skip): builtin vb. — kenar üretilmez.
}

func resolveAndAddCallEdge(actx *analysisContext, fi *funcInfo, call *ast.CallExpr) {
	if id, ok := call.Fun.(*ast.Ident); ok && goBuiltins[id.Name] {
		return
	}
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
	actx.addEdge(Edge{
		Kind:       EdgeCalls,
		From:       NodeRef{Kind: funcKind(fi), QualifiedName: fi.qname, RelativePath: fi.file.relativePath},
		To:         target.ref,
		Resolution: target.resolution,
		Evidence:   evidence,
		Ambiguity:  target.ambiguity,
	})
	addTestsEdge(actx, fi, target, span)
}

// addTestsEdge — a Test that calls an in-workspace Function or Method also
// TESTS it (TypeScript adapter convention). The edge keeps the resolution and
// ambiguity of the CALLS edge: without go/types a heuristic call is a heuristic
// TESTS edge. UnknownExternal targets and other Test nodes get no TESTS edge.
func addTestsEdge(actx *analysisContext, fi *funcInfo, target *callTarget, span *Span) {
	if !fi.isTest || (target.ref.Kind != "Function" && target.ref.Kind != "Method") {
		return
	}
	actx.addEdge(Edge{
		Kind:       EdgeTests,
		From:       NodeRef{Kind: "Test", QualifiedName: fi.qname, RelativePath: fi.file.relativePath},
		To:         target.ref,
		Resolution: target.resolution,
		Evidence: []Evidence{{
			Kind:            EvidenceKindAstSpan,
			Span:            span,
			AnalyzerID:      AnalyzerID,
			AnalyzerVersion: AnalyzerVersion,
			Rationale: fmt.Sprintf(
				"TESTS: call expression in test %s was resolved to %s with the resolution of its CALLS edge (%s).",
				fi.qname, target.ref.QualifiedName, target.resolution,
			),
		}},
		Ambiguity: target.ambiguity,
	})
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
	switch fun := expr.(type) {
	case *ast.Ident:
		if goBuiltins[fun.Name] {
			return nil
		}
		if samePkg, ok := actx.pkgFuncs[fi.pkgKey][fun.Name]; ok && samePkg.recv == "" {
			return &callTarget{
				ref:        NodeRef{Kind: funcKind(samePkg), QualifiedName: samePkg.qname, RelativePath: samePkg.file.relativePath},
				resolution: ResolutionVerified,
				rationale: fmt.Sprintf(
					"CALLS: %s → %s; resolved with go/ast to a function defined in package '%s' in the same directory (verified).",
					fi.qname, samePkg.qname, fi.file.pkgNameText,
				),
			}
		}
		name := boundExprText(fun.Name)
		return &callTarget{
			ref:        NodeRef{Kind: "UnknownExternal", QualifiedName: name},
			resolution: ResolutionUnresolved,
			rationale: fmt.Sprintf(
				"CALLS: '%s' did not match any defined symbol; no fabricated target was produced (unresolved).",
				name,
			),
		}
	case *ast.SelectorExpr:
		selName := fun.Sel.Name
		// Call text is bounded before it is used as a name or quoted anywhere.
		text := sourceText(actx.fset, fi.file, expr)
		// (a) Doğrudan paket nitelikli çağrı (pkgAlias.Func): import tablosundan çöz.
		if directX, isDirect := fun.X.(*ast.Ident); isDirect {
			if imp, ok := fi.file.imports[directX.Name]; ok {
				return resolveImportedSelectorCall(actx, fi, imp, selName, text)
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
			if _, ok := fi.file.imports[x.Name]; ok {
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
	default:
		// FuncLit çağrısı, generic instantiation vb.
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
