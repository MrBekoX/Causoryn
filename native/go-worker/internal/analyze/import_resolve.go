// import_resolve.go — package-qualified import matching and selector call resolution.
package analyze

import (
	"fmt"
	"path"
	"sort"
	"strings"
)

// importMatch — the workspace packages an import matches without go.mod:
// directory suffix first, then package name / basename.
type importMatch struct {
	pkgs     []pkgKey
	bySuffix bool
}

// matchImport computes the no-go.mod package match of an import once.
func (actx *analysisContext) matchImport(imp importSpec) importMatch {
	if match, ok := actx.importMatches[imp.id]; ok {
		return match
	}
	//    (a) Önce dizin yolu son-ek eşleşmesi (".../a/util" → "a/util").
	var suffixPkgs []pkgKey
	cleanedImport := strings.TrimRight(imp.importPath, "/")
	for _, pk := range actx.importablePkgs {
		if pk.dir == "." {
			continue
		}
		if cleanedImport == pk.dir || strings.HasSuffix(cleanedImport, "/"+pk.dir) {
			if !imp.aliased && pk.name != imp.localName && path.Base(pk.dir) != imp.localName {
				continue
			}
			suffixPkgs = append(suffixPkgs, pk)
		}
	}

	matchedPkgs := suffixPkgs
	matchedBySuffix := len(suffixPkgs) > 0

	//    (b) Son-ek eşleşmesi yoksa paket adı / basename eşleşmesi.
	if len(matchedPkgs) == 0 {
		seen := map[pkgKey]bool{}
		addByName := func(name string) {
			for _, pk := range actx.importablePkgsByName[name] {
				if !seen[pk] {
					seen[pk] = true
					matchedPkgs = append(matchedPkgs, pk)
				}
			}
		}
		if !imp.aliased {
			addByName(imp.localName)
		} else {
			base := path.Base(cleanedImport)
			addByName(base)
		}
		sort.Slice(matchedPkgs, func(i, j int) bool {
			if matchedPkgs[i].dir != matchedPkgs[j].dir {
				return matchedPkgs[i].dir < matchedPkgs[j].dir
			}
			return matchedPkgs[i].name < matchedPkgs[j].name
		})
	}

	match := importMatch{pkgs: matchedPkgs, bySuffix: matchedBySuffix}
	if actx.importMatches == nil {
		actx.importMatches = map[int]importMatch{}
	}
	actx.importMatches[imp.id] = match
	return match
}

// pkgCallees — the packages of a match that define a top-level func.
type pkgCallees struct {
	count     int           // packages that define the func
	only      *funcInfo     // the callee when count == 1 (the first declaration)
	onlyDecls []*funcInfo   // every declaration of the callee in that package when count == 1
	labels    candidateList // callee labels when count > 1
	dirLabels candidateList // "<pkg>.<func> (<dir>)" of every package when count == 1
}

// calleeKey — cache key of pkgCallees: the import (by id) whose packages are
// searched (its go.mod directory, or its no-go.mod match), plus the selector.
type calleeKey struct {
	goMod       bool
	importID    int
	sel         string
	minTypeArgs int
}

// calleesIn finds the packages among pkgs that define sel, once per key.
func (actx *analysisContext) calleesIn(key calleeKey, pkgs []pkgKey) pkgCallees {
	if callees, ok := actx.pkgCallees[key]; ok {
		return callees
	}
	var found, all []*funcInfo
	for _, pk := range pkgs {
		if decls := filterGenericFuncs(nonTestFuncs(actx.pkgFuncs[pk][key.sel]), key.minTypeArgs); len(decls) > 0 {
			found = append(found, decls[0])
			all = append(all, decls...)
		}
	}
	callees := pkgCallees{count: len(found)}
	switch {
	case len(found) > 1:
		callees.labels = capCandidates(formatCandidateLabels(all))
	case len(found) == 1:
		callees.only = found[0]
		callees.onlyDecls = all
		dirCandidates := make([]string, 0, len(pkgs))
		for _, pk := range pkgs {
			dirCandidates = append(dirCandidates, boundName(fmt.Sprintf("%s.%s (%s)", pk.name, key.sel, pk.dir)))
		}
		sortStrings(dirCandidates)
		callees.dirLabels = capCandidates(dirCandidates)
	}
	if actx.pkgCallees == nil {
		actx.pkgCallees = map[calleeKey]pkgCallees{}
	}
	actx.pkgCallees[key] = callees
	return callees
}

// pkgLabel — the bounded name and directory of a package, for rationales.
type pkgLabel struct {
	name string
	dir  string
}

func (actx *analysisContext) pkgText(pk pkgKey) pkgLabel {
	if label, ok := actx.pkgTexts[pk]; ok {
		return label
	}
	label := pkgLabel{name: boundName(pk.name), dir: boundName(pk.dir)}
	if actx.pkgTexts == nil {
		actx.pkgTexts = map[pkgKey]pkgLabel{}
	}
	actx.pkgTexts[pk] = label
	return label
}

func resolveImportedSelectorCall(
	actx *analysisContext,
	fi *funcInfo,
	imp importSpec,
	selName string,
	text string,
	minTypeArgs int,
	handler bool,
) *callTarget {
	// 1) go.mod tam modül yolu eşleşmesi → verified!
	if imp.modMatched {
		targetDir := imp.modDir
		dirPkgs := actx.pkgsByDir[targetDir]
		if len(dirPkgs) == 1 {
			targetPkg := dirPkgs[0]
			if decls := filterGenericFuncs(nonTestFuncs(actx.pkgFuncs[targetPkg][selName]), minTypeArgs); len(decls) > 0 {
				how := fmt.Sprintf("import path '%s' resolved exactly to directory '%s' via go.mod", imp.pathText, imp.modDirText)
				return funcDeclsTarget(fi, decls, "CALLS", how)
			}
			if !handler && isDeclaredType(actx, targetPkg, selName, minTypeArgs, true) {
				return nil
			}
			return &callTarget{
				ref:        NodeRef{Kind: "UnknownExternal", QualifiedName: text},
				resolution: ResolutionUnresolved,
				rationale: fmt.Sprintf(
					"CALLS: '%s' is not defined in package '%s' (%s) resolved via go.mod; no fabricated target was produced (unresolved).",
					text, actx.pkgText(targetPkg).name, imp.modDirText,
				),
			}
		}
		if len(dirPkgs) > 1 {
			callees := actx.calleesIn(calleeKey{goMod: true, importID: imp.id, sel: selName, minTypeArgs: minTypeArgs}, dirPkgs)
			if callees.count > 1 {
				return &callTarget{
					ref:        NodeRef{Kind: "UnknownExternal", QualifiedName: text},
					resolution: ResolutionUnresolved,
					ambiguity: callees.labels.ambiguity(fmt.Sprintf(
						"multiple package declarations found in directory '%s'; the ambiguity could not be resolved (unresolved).",
						imp.modDirText,
					)),
					rationale: fmt.Sprintf(
						"CALLS: '%s' has multiple candidate packages in directory '%s' (unresolved).",
						text, imp.modDirText,
					),
				}
			}
		}
		// go.mod eşleşti ama hedef dizin analiz setinde yok (analiz dışı modül alt paketi).
		return &callTarget{
			ref:        NodeRef{Kind: "UnknownExternal", QualifiedName: text},
			resolution: ResolutionHeuristic,
			ambiguity: &Ambiguity{
				Candidates: []string{text},
				Reason: fmt.Sprintf(
					"import path '%s' resolves to directory '%s' outside the analysis set (heuristic).",
					imp.pathText, imp.modDirText,
				),
			},
			rationale: fmt.Sprintf(
				"CALLS: %s → %s; import path outside the analysis set, represented on UnknownExternal (heuristic).",
				fi.qname, text,
			),
		}
	}

	// Caller dosyası bir go.mod kapsamındaysa ve import hiçbir go.mod modülüne
	// uymuyorsa dış (stdlib/third-party) pakettir — yerel dizin basename'iyle
	// yanlış eşleştirme yapılmaz.
	if fileHasGoverningModule(actx.modRoots, actx.workRoots, fi.file.dir) {
		return &callTarget{
			ref:        NodeRef{Kind: "UnknownExternal", QualifiedName: text},
			resolution: ResolutionHeuristic,
			ambiguity: &Ambiguity{
				Candidates: []string{text},
				Reason: fmt.Sprintf(
					"package call outside the analysis set ('%s'); it does not match the go.mod module path, so it is represented on UnknownExternal (heuristic).",
					imp.pathText,
				),
			},
			rationale: fmt.Sprintf(
				"CALLS: %s → %s; package call outside the analysis set, the call text is represented on UnknownExternal (heuristic).",
				fi.qname, text,
			),
		}
	}

	// 2) go.mod olmadan workspace paket eşleştirmesi — ASLA verified üretilmez!
	match := actx.matchImport(imp)
	matchedPkgs := match.pkgs

	if len(matchedPkgs) == 1 {
		pk := matchedPkgs[0]
		label := actx.pkgText(pk)
		if decls := filterGenericFuncs(nonTestFuncs(actx.pkgFuncs[pk][selName]), minTypeArgs); len(decls) > 0 {
			callee := decls[0]
			matchKind := "package name"
			if match.bySuffix {
				matchKind = "directory suffix"
			}
			target := &callTarget{
				ref:        NodeRef{Kind: funcKind(callee), QualifiedName: callee.qname, RelativePath: callee.file.relativePath},
				resolution: ResolutionHeuristic,
				ambiguity: &Ambiguity{
					Candidates: formatCandidateLabels(decls),
					Reason: fmt.Sprintf(
						"package-qualified call matched by the %s rule without go.mod to package '%s' (%s); no go/types or go.mod verification (heuristic).",
						matchKind, label.name, label.dir,
					),
				},
				rationale: fmt.Sprintf(
					"CALLS: %s → %s; package-qualified call matched by the %s rule without go.mod to package '%s' (%s) in the analysis set (heuristic).",
					fi.qname, callee.qname, matchKind, label.name, label.dir,
				),
			}
			for _, d := range decls[1:] {
				target.also = append(target.also, NodeRef{Kind: funcKind(d), QualifiedName: d.qname, RelativePath: d.file.relativePath})
			}
			return target
		}
		if !handler && isDeclaredType(actx, pk, selName, minTypeArgs, true) {
			return nil
		}
		return &callTarget{
			ref:        NodeRef{Kind: "UnknownExternal", QualifiedName: text},
			resolution: ResolutionUnresolved,
			rationale: fmt.Sprintf(
				"CALLS: '%s' is not defined in package '%s' (%s) in the analysis set; no fabricated target was produced (unresolved).",
				text, label.name, label.dir,
			),
		}
	}

	if len(matchedPkgs) > 1 {
		callees := actx.calleesIn(calleeKey{importID: imp.id, sel: selName, minTypeArgs: minTypeArgs}, matchedPkgs)
		if callees.count > 1 {
			return &callTarget{
				ref:        NodeRef{Kind: "UnknownExternal", QualifiedName: text},
				resolution: ResolutionUnresolved,
				ambiguity: callees.labels.ambiguity(fmt.Sprintf(
					"import path '%s' matched multiple workspace directories without go.mod; the ambiguity could not be resolved (unresolved).",
					imp.pathText,
				)),
				rationale: fmt.Sprintf(
					"CALLS: '%s' matched multiple candidate packages without go.mod (%d candidates); no fabricated target was produced (unresolved).",
					text, callees.labels.total,
				),
			}
		}
		if callees.count == 1 {
			only := callees.only
			target := &callTarget{
				ref:        NodeRef{Kind: funcKind(only), QualifiedName: only.qname, RelativePath: only.file.relativePath},
				resolution: ResolutionHeuristic,
				ambiguity: callees.dirLabels.ambiguity(fmt.Sprintf(
					"import path '%s' matched multiple directories without go.mod; '%s' is defined in only one of them, so it was linked heuristically.",
					imp.pathText, boundName(selName),
				)),
				rationale: fmt.Sprintf(
					"CALLS: %s → %s; import path '%s' matched a single symbol candidate across multiple directories without go.mod (heuristic).",
					fi.qname, only.qname, imp.pathText,
				),
			}
			for _, d := range callees.onlyDecls[1:] {
				target.also = append(target.also, NodeRef{Kind: funcKind(d), QualifiedName: d.qname, RelativePath: d.file.relativePath})
			}
			return target
		}
		return &callTarget{
			ref:        NodeRef{Kind: "UnknownExternal", QualifiedName: text},
			resolution: ResolutionUnresolved,
			rationale: fmt.Sprintf(
				"CALLS: '%s' is not defined in any candidate package; no fabricated target was produced (unresolved).",
				text,
			),
		}
	}

	// 3) Analiz setinde eşleşen paket yok → dış package (stdlib / third-party) → heuristic + UnknownExternal.
	return &callTarget{
		ref:        NodeRef{Kind: "UnknownExternal", QualifiedName: text},
		resolution: ResolutionHeuristic,
		ambiguity: &Ambiguity{
			Candidates: []string{text},
			Reason: fmt.Sprintf(
				"package call outside the analysis set ('%s'); the call text is represented on UnknownExternal (heuristic).",
				boundName(imp.localName),
			),
		},
		rationale: fmt.Sprintf(
			"CALLS: %s → %s; package call outside the analysis set, the call text is represented on UnknownExternal (heuristic).",
			fi.qname, text,
		),
	}
}
