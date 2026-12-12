// embedding.go — INHERITS edges for Go type embedding (struct embedded fields
// and interface embedded types). Go has no classes: embedding is the closest
// inheritance fact an AST proves. Interface satisfaction (IMPLEMENTS) needs
// go/types and is NOT claimed.
//
// Direction (TypeScript adapter convention): embedding type -> embedded type.
// Resolution (same honesty as CALLS):
//   - a bare name declared in the same directory + package -> `verified`;
//   - `pkg.T` through a go.mod module path to a directory with exactly one
//     package that declares T -> `verified`; several packages in that
//     directory, or a go.mod-less suffix/name match -> `heuristic` when one
//     candidate declares T, `unresolved` otherwise;
//   - a package outside the analysis set (standard library, third party) or a
//     predeclared identifier (error, any, comparable, basic types in structs)
//     -> `heuristic` on UnknownExternal;
//   - anything else -> `unresolved` on UnknownExternal (no warning: a warning
//     would turn every result with an embedded `error` into `partial`).
//
// Union and ~T constraint elements of an interface are not embeddings and are
// skipped.
package analyze

import (
	"fmt"
	"go/ast"
)

var structPredeclared = map[string]bool{
	"any": true, "bool": true, "byte": true, "complex128": true, "complex64": true,
	"error": true, "float32": true, "float64": true, "int": true, "int16": true,
	"int32": true, "int64": true, "int8": true, "rune": true, "string": true,
	"uint": true, "uint16": true, "uint32": true, "uint64": true, "uint8": true,
	"uintptr": true,
}

var interfacePredeclared = map[string]bool{"any": true, "comparable": true, "error": true}

// embeddedName — the named type of an embedded field/element: `T`, `*T`,
// `pkg.T`, `T[X]`, `pkg.T[X]`. ok is false for union and other elements.
func embeddedName(expr ast.Expr) (ident *ast.Ident, pkg *ast.Ident, ok bool) {
	for {
		switch v := expr.(type) {
		case *ast.StarExpr:
			expr = v.X
		case *ast.ParenExpr:
			expr = v.X
		case *ast.IndexExpr:
			expr = v.X
		case *ast.IndexListExpr:
			expr = v.X
		case *ast.Ident:
			return v, nil, true
		case *ast.SelectorExpr:
			base, isIdent := v.X.(*ast.Ident)
			if !isIdent {
				return nil, nil, false
			}
			return v.Sel, base, true
		default:
			return nil, nil, false
		}
	}
}

// embeddedTarget — the decision for one embedded type.
type embeddedTarget struct {
	ref        NodeRef
	resolution string
	ambiguity  *Ambiguity
	rationale  string
	// also — the further declarations of a type name that several files of one
	// package declare under build constraints: each candidate gets an edge.
	also []NodeRef
}

type embeddingResolver struct {
	actx      *analysisContext
	gb        *graphBuilder
	typeIndex map[pkgKey]map[string]*typeInfo
	// typeDecls — every declaration of a type name (a name that build
	// constraints declare in several files has several).
	typeDecls map[pkgKey]map[string][]*typeInfo
}

// declared — the decision for a type that decls declare in one package. The
// declarations whose file name suffix excludes the owner's file's are not
// competitors. A single remaining declaration whose file's build-constraint
// terms are a subset of the owner's file's (gateset.go) is `verified` when
// verifiedOK; every other case is `heuristic` and lists each declaration as a
// candidate.
func (r *embeddingResolver) declared(owner *typeInfo, decls []*typeInfo, verifiedOK bool, how string) embeddedTarget {
	var competing []*typeInfo
	for _, d := range decls {
		if !gateExcludes(owner.file, d.file) {
			competing = append(competing, d)
		}
	}
	if len(competing) > 0 {
		decls = competing
	}
	first := decls[0]
	gatedBy := ""
	if !gateCovers(owner.file, first.file) {
		gatedBy = fmt.Sprintf("the declaring file '%s' depends on the build constraint %s that the file '%s' does not carry", boundName(first.file.relativePath), gateWhy(owner.file, first.file), boundName(owner.file.relativePath))
	}
	if len(decls) == 1 && gatedBy == "" && verifiedOK {
		return r.found(owner, first, ResolutionVerified, how, false)
	}
	labels := make([]string, 0, len(decls))
	counts := map[string]int{}
	for _, d := range decls {
		counts[d.qname]++
	}
	for _, d := range decls {
		if counts[d.qname] > 1 {
			labels = append(labels, fmt.Sprintf("%s (%s)", d.qname, d.file.relativePath))
		} else {
			labels = append(labels, d.qname)
		}
	}
	sortStrings(labels)
	reason := how
	switch {
	case len(decls) > 1:
		reason = fmt.Sprintf("the type is declared %d times in the package (files that depend on the build configuration); the build context that selects one is not known", len(decls))
	case gatedBy != "":
		reason = how + "; " + gatedBy + "; the build context is not known"
	}
	out := embeddedTarget{
		ref:        r.gb.typeRef(first),
		resolution: ResolutionHeuristic,
		rationale:  fmt.Sprintf("INHERITS: %s embeds %s; %s (heuristic).", owner.qname, first.qname, reason),
		ambiguity:  capCandidates(labels).ambiguity(reason + " (heuristic)."),
	}
	for _, d := range decls[1:] {
		out.also = append(out.also, r.gb.typeRef(d))
	}
	return out
}

func (r *embeddingResolver) external(owner *typeInfo, text, resolution, why string) embeddedTarget {
	out := embeddedTarget{
		ref:        NodeRef{Kind: "UnknownExternal", QualifiedName: text},
		resolution: resolution,
		rationale:  fmt.Sprintf("INHERITS: %s embeds '%s'; %s (%s).", owner.qname, text, why, resolution),
	}
	if resolution == ResolutionHeuristic {
		out.ambiguity = &Ambiguity{Candidates: []string{text}, Reason: why + " (heuristic)."}
	}
	return out
}

func (r *embeddingResolver) found(owner *typeInfo, target *typeInfo, resolution, how string, ambiguous bool) embeddedTarget {
	out := embeddedTarget{
		ref:        r.gb.typeRef(target),
		resolution: resolution,
		rationale:  fmt.Sprintf("INHERITS: %s embeds %s; %s (%s).", owner.qname, target.qname, how, resolution),
	}
	if ambiguous {
		out.ambiguity = &Ambiguity{Candidates: []string{target.qname}, Reason: how + " (heuristic)."}
	}
	return out
}

// lookupIn — the declarations of name in the packages among pks (every
// declaration of a package, in package order).
func (r *embeddingResolver) lookupIn(pks []pkgKey, name string) []*typeInfo {
	var hits []*typeInfo
	for _, pk := range pks {
		hits = append(hits, r.typeDecls[pk][name]...)
	}
	return hits
}

// packagesOf — the number of distinct packages among the declarations.
func packagesOf(decls []*typeInfo) int {
	seen := map[pkgKey]bool{}
	for _, d := range decls {
		seen[d.pkgKey] = true
	}
	return len(seen)
}

func (r *embeddingResolver) resolve(owner *typeInfo, ident, pkg *ast.Ident, inInterface bool) embeddedTarget {
	if pkg == nil {
		if decls := r.typeDecls[owner.pkgKey][ident.Name]; len(decls) > 0 {
			return r.declared(owner, decls, true,
				fmt.Sprintf("the type is declared in package '%s' in the same directory (go/ast)", owner.file.pkgNameText))
		}
		if dotTarget, ok := resolveDotImportEmbed(r, owner, ident.Name); ok {
			return dotTarget
		}
		predeclared := structPredeclared
		if inInterface {
			predeclared = interfacePredeclared
		}
		text := boundName(ident.Name)
		if predeclared[ident.Name] {
			return r.external(owner, text, ResolutionHeuristic, "the name is a predeclared Go identifier (no go/types scope resolution)")
		}
		return r.external(owner, text, ResolutionUnresolved, "no type with that name is declared in the same package; no fabricated target was produced")
	}
	text := boundName(pkg.Name + "." + ident.Name)
	imp, ok := owner.file.imports[pkg.Name]
	if !ok {
		return r.external(owner, text, ResolutionUnresolved, "the qualifier is not an import of the file; no fabricated target was produced")
	}
	return r.resolveImported(owner, imp, ident.Name, text)
}

func (r *embeddingResolver) resolveImported(owner *typeInfo, imp importSpec, name, text string) embeddedTarget {
	actx := r.actx
	if imp.modMatched {
		pks := actx.pkgsByDir[imp.modDir]
		hits := r.lookupIn(pks, name)
		switch {
		case len(pks) == 0:
			return r.external(owner, text, ResolutionHeuristic,
				fmt.Sprintf("import path '%s' resolves to directory '%s' outside the analysis set", imp.pathText, imp.modDirText))
		case len(pks) == 1 && len(hits) >= 1:
			return r.declared(owner, hits, true,
				fmt.Sprintf("import path '%s' resolved exactly to directory '%s' via go.mod", imp.pathText, imp.modDirText))
		case len(pks) > 1 && len(hits) == 1:
			return r.found(owner, hits[0], ResolutionHeuristic,
				fmt.Sprintf("directory '%s' holds several packages and only one declares the type", imp.modDirText), true)
		}
		return r.external(owner, text, ResolutionUnresolved,
			fmt.Sprintf("the type was not found uniquely in directory '%s' resolved via go.mod; no fabricated target was produced", imp.modDirText))
	}
	if fileHasGoverningModule(actx.modRoots, actx.workRoots, owner.file.dir) {
		return r.external(owner, text, ResolutionHeuristic,
			fmt.Sprintf("import path '%s' matches no go.mod module path, so it is outside the analysis set", imp.pathText))
	}
	match := actx.matchImport(imp)
	if len(match.pkgs) == 0 {
		return r.external(owner, text, ResolutionHeuristic,
			fmt.Sprintf("no go.mod governs the file and no workspace package matches import path '%s'", imp.pathText))
	}
	hits := r.lookupIn(match.pkgs, name)
	if len(hits) >= 1 && packagesOf(hits) == 1 {
		return r.declared(owner, hits, false,
			"the import path was matched to a workspace package without go.mod verification")
	}
	if len(hits) == 1 {
		return r.found(owner, hits[0], ResolutionHeuristic,
			"the import path was matched to a workspace package without go.mod verification", true)
	}
	return r.external(owner, text, ResolutionUnresolved,
		"the type was not found uniquely in the workspace packages matched without go.mod; no fabricated target was produced")
}

// emitInheritsEdges — INHERITS for every embedded field of a struct and every
// embedded named type of an interface.
func emitInheritsEdges(actx *analysisContext, gb *graphBuilder, types []*typeInfo, typeIndex map[pkgKey]map[string]*typeInfo) {
	r := &embeddingResolver{actx: actx, gb: gb, typeIndex: typeIndex, typeDecls: map[pkgKey]map[string][]*typeInfo{}}
	for _, ti := range types {
		if r.typeDecls[ti.pkgKey] == nil {
			r.typeDecls[ti.pkgKey] = map[string][]*typeInfo{}
		}
		r.typeDecls[ti.pkgKey][ti.name] = append(r.typeDecls[ti.pkgKey][ti.name], ti)
	}
	for _, ti := range types {
		var fields *ast.FieldList
		inInterface := false
		switch spec := ti.spec.Type.(type) {
		case *ast.StructType:
			fields = spec.Fields
		case *ast.InterfaceType:
			fields, inInterface = spec.Methods, true
		}
		if fields == nil {
			continue
		}
		for _, field := range fields.List {
			if len(field.Names) != 0 {
				continue
			}
			ident, pkg, ok := embeddedName(field.Type)
			if !ok {
				continue
			}
			if gb.sizeBudget.exceeded {
				return
			}
			target := r.resolve(ti, ident, pkg, inInterface)
			for _, to := range append([]NodeRef{target.ref}, target.also...) {
				if to == (NodeRef{Kind: ti.kind, QualifiedName: ti.qname, RelativePath: ti.file.relativePath}) {
					continue
				}
				gb.addEdge(Edge{
					Kind:       EdgeInherits,
					From:       gb.typeRef(ti),
					To:         to,
					Resolution: target.resolution,
					Evidence: []Evidence{{
						Kind:            EvidenceKindAstSpan,
						Span:            gb.declSpan(ti.file, field.Type.Pos(), field.Type.End()),
						AnalyzerID:      AnalyzerID,
						AnalyzerVersion: AnalyzerVersion,
						Rationale:       target.rationale,
					}},
					Ambiguity: target.ambiguity,
				})
			}
		}
	}
}
