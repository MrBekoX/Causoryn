// dot_imports.go — dot-import resolution for bare calls and embedded types,
// plus generic type-parameter and non-test declaration helpers.
package analyze

import (
	"fmt"
	"go/ast"
	"strings"
)

func typeParamCount(params *ast.FieldList) int {
	if params == nil {
		return 0
	}
	return params.NumFields()
}

// nonTestFuncs returns declarations from non-test files (visible to external importers).
func nonTestFuncs(decls []*funcInfo) []*funcInfo {
	if len(decls) == 0 {
		return nil
	}
	var out []*funcInfo
	for _, d := range decls {
		if !strings.HasSuffix(d.file.relativePath, "_test.go") {
			out = append(out, d)
		}
	}
	return out
}

// nonTestTypes returns type declarations from non-test files (visible to external importers).
func nonTestTypes(decls []*typeInfo) []*typeInfo {
	if len(decls) == 0 {
		return nil
	}
	var out []*typeInfo
	for _, d := range decls {
		if !strings.HasSuffix(d.file.relativePath, "_test.go") {
			out = append(out, d)
		}
	}
	return out
}

// filterGenericFuncs filters decls to functions that can accept minTypeArgs
// explicit type arguments (when minTypeArgs == 0, all decls pass through).
func filterGenericFuncs(decls []*funcInfo, minTypeArgs int) []*funcInfo {
	if minTypeArgs <= 0 || len(decls) == 0 {
		return decls
	}
	var out []*funcInfo
	for _, d := range decls {
		if typeParamCount(d.decl.Type.TypeParams) >= minTypeArgs {
			out = append(out, d)
		}
	}
	return out
}

// isDeclaredType checks whether pk declares a type named name (optionally
// requiring at least minTypeArgs generic type parameters and non-test files).
func isDeclaredType(actx *analysisContext, pk pkgKey, name string, minTypeArgs int, nonTestOnly bool) bool {
	ti := actx.typeIndex[pk][name]
	if ti == nil {
		return false
	}
	if nonTestOnly && strings.HasSuffix(ti.file.relativePath, "_test.go") {
		return false
	}
	return minTypeArgs <= 0 || typeParamCount(ti.spec.TypeParams) >= minTypeArgs
}

// isSameFilePkgDecl reports whether name is declared at package scope in f
// (e.g. a package-level var or const that shadows any dot-imported symbol).
func (f *fileCtx) isSameFilePkgDecl(name string) bool {
	return f.f != nil && f.f.Scope != nil && f.f.Scope.Lookup(name) != nil
}

// resolveDotImportCall resolves an exported bare identifier against the file's
// dot-imported packages. Returns (target, true) when resolved to a function or
// (nil, true) when skipped as a dot-imported type conversion.
func resolveDotImportCall(
	actx *analysisContext,
	fi *funcInfo,
	name string,
	kind string,
	handler bool,
	minTypeArgs int,
) (*callTarget, bool) {
	if len(fi.file.dotImports) == 0 || !ast.IsExported(name) || fi.file.isSameFilePkgDecl(name) {
		return nil, false
	}
	governed := fileHasGoverningModule(actx.modRoots, actx.workRoots, fi.file.dir)
	var hits []*funcInfo
	seenFunc := map[string]bool{}
	funcPkgs := map[pkgKey]bool{}
	var singleGoModImp importSpec
	singleGoMod := false
	hasExternalDot := false
	hasTypeHit := false

	collectPkg := func(pk pkgKey, fromSingleGoMod bool, imp importSpec) {
		decls := filterGenericFuncs(nonTestFuncs(actx.pkgFuncs[pk][name]), minTypeArgs)
		for _, d := range decls {
			key := d.file.relativePath + "\x00" + d.qname
			if !seenFunc[key] {
				seenFunc[key] = true
				hits = append(hits, d)
			}
		}
		if len(decls) > 0 {
			funcPkgs[pk] = true
			if fromSingleGoMod {
				singleGoModImp = imp
				singleGoMod = true
			}
		}
		if !handler && isDeclaredType(actx, pk, name, minTypeArgs, true) {
			hasTypeHit = true
		}
	}

	for _, imp := range fi.file.dotImports {
		if imp.modMatched {
			dirPkgs := actx.pkgsByDir[imp.modDir]
			if len(dirPkgs) == 0 {
				hasExternalDot = true
				continue
			}
			for _, pk := range dirPkgs {
				collectPkg(pk, len(dirPkgs) == 1, imp)
			}
			continue
		}
		if governed {
			hasExternalDot = true
			continue
		}
		match := actx.matchImport(imp)
		if len(match.pkgs) == 0 {
			hasExternalDot = true
			continue
		}
		for _, pk := range match.pkgs {
			collectPkg(pk, false, imp)
		}
	}

	if len(hits) > 0 {
		if len(funcPkgs) == 1 && singleGoMod && !hasExternalDot {
			how := fmt.Sprintf("resolved through dot import '%s' to directory '%s' via go.mod", singleGoModImp.pathText, singleGoModImp.modDirText)
			if kind == "ROUTES_TO" {
				how = fmt.Sprintf("%s is a handler function resolved through dot import '%s' (go.mod", hits[0].qname, singleGoModImp.pathText)
			}
			return funcDeclsTarget(fi, hits, kind, how), true
		}
		candidates := capCandidates(formatCandidateLabels(hits))
		reason := fmt.Sprintf("bare call '%s' resolved through dot import without full uniqueness guarantee (heuristic).", boundName(name))
		if len(funcPkgs) > 1 {
			reason = fmt.Sprintf("bare call '%s' matched %d dot-imported packages; the ambiguity could not be resolved statically (heuristic).", boundName(name), len(funcPkgs))
		}
		first := hits[0]
		target := &callTarget{
			ref:        NodeRef{Kind: funcKind(first), QualifiedName: first.qname, RelativePath: first.file.relativePath},
			resolution: ResolutionHeuristic,
			ambiguity:  candidates.ambiguity(reason),
			rationale:  fmt.Sprintf("%s: %s → %s; %s", kind, fi.qname, first.qname, reason),
		}
		for _, d := range hits[1:] {
			target.also = append(target.also, NodeRef{Kind: funcKind(d), QualifiedName: d.qname, RelativePath: d.file.relativePath})
		}
		return target, true
	}

	if !handler && hasTypeHit && !hasExternalDot {
		return nil, true
	}
	return nil, false
}

// resolveDotImportEmbed resolves an exported bare embedded type name against
// the owner file's dot-imported packages.
func resolveDotImportEmbed(r *embeddingResolver, owner *typeInfo, name string) (embeddedTarget, bool) {
	if len(owner.file.dotImports) == 0 || !ast.IsExported(name) {
		return embeddedTarget{}, false
	}
	governed := fileHasGoverningModule(r.actx.modRoots, r.actx.workRoots, owner.file.dir)
	var hits []*typeInfo
	seenType := map[string]bool{}
	typePkgs := map[pkgKey]bool{}
	var singleGoModImp importSpec
	singleGoMod := false
	hasExternalDot := false

	collectPkg := func(pk pkgKey, fromSingleGoMod bool, imp importSpec) {
		decls := nonTestTypes(r.typeDecls[pk][name])
		for _, d := range decls {
			key := d.file.relativePath + "\x00" + d.qname
			if !seenType[key] {
				seenType[key] = true
				hits = append(hits, d)
			}
		}
		if len(decls) > 0 {
			typePkgs[pk] = true
			if fromSingleGoMod {
				singleGoModImp = imp
				singleGoMod = true
			}
		}
	}

	for _, imp := range owner.file.dotImports {
		if imp.modMatched {
			dirPkgs := r.actx.pkgsByDir[imp.modDir]
			if len(dirPkgs) == 0 {
				hasExternalDot = true
				continue
			}
			for _, pk := range dirPkgs {
				collectPkg(pk, len(dirPkgs) == 1, imp)
			}
			continue
		}
		if governed {
			hasExternalDot = true
			continue
		}
		match := r.actx.matchImport(imp)
		if len(match.pkgs) == 0 {
			hasExternalDot = true
			continue
		}
		for _, pk := range match.pkgs {
			collectPkg(pk, false, imp)
		}
	}

	if len(hits) == 0 {
		return embeddedTarget{}, false
	}
	if len(typePkgs) == 1 {
		verifiedOK := singleGoMod && !hasExternalDot
		how := "the embedded type was matched through a dot import without go.mod verification"
		if singleGoMod {
			how = fmt.Sprintf("dot import '%s' resolved to directory '%s' via go.mod", singleGoModImp.pathText, singleGoModImp.modDirText)
		}
		return r.declared(owner, hits, verifiedOK, how), true
	}

	labels := make([]string, 0, len(hits))
	counts := map[string]int{}
	for _, d := range hits {
		counts[d.qname]++
	}
	for _, d := range hits {
		if counts[d.qname] > 1 {
			labels = append(labels, fmt.Sprintf("%s (%s)", d.qname, d.file.relativePath))
		} else {
			labels = append(labels, d.qname)
		}
	}
	sortStrings(labels)
	reason := fmt.Sprintf("embedded type '%s' matched %d dot-imported packages (heuristic).", boundName(name), len(typePkgs))
	first := hits[0]
	out := embeddedTarget{
		ref:        r.gb.typeRef(first),
		resolution: ResolutionHeuristic,
		rationale:  fmt.Sprintf("INHERITS: %s embeds %s; %s", owner.qname, first.qname, reason),
		ambiguity:  capCandidates(labels).ambiguity(reason),
	}
	for _, d := range hits[1:] {
		out.also = append(out.also, r.gb.typeRef(d))
	}
	return out, true
}
