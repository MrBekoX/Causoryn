// imports.go — file-level IMPORTS edges (importing File -> imported package
// files or an UnknownExternal node).
//
// Resolution (no go/types, no build context):
//   - the import path maps through a go.mod module path to a directory that
//     holds exactly one importable package (not main, not a _test package) in
//     the analysis set -> `verified` edges to that package's non-test files;
//   - the directory holds several importable package names (build-constraint
//     variants) -> `heuristic` edges to all of its files, with ambiguity;
//   - the directory holds only package main or test files -> `unresolved`
//     (Go rejects such an import) on UnknownExternal;
//   - the directory is not in the analysis set, the path maps to no module, or
//     it is a standard-library / third-party path -> `heuristic` on
//     UnknownExternal (the worker cannot prove the package exists);
//   - without any governing go.mod only a directory-suffix match is used and
//     it is never `verified`;
//   - a relative path ("./x") is `unresolved`; `import "C"` is not a package.
//
// Build constraints and GOOS/GOARCH file-name suffixes are not evaluated, so
// every non-test file of the directory counts. An import links at most
// MaxImportTargetFiles files (sorted by path); a longer directory is cut and
// every edge's evidence rationale states how many files were omitted (no
// result-wide warning, so a large package never turns the result partial).
//
// An import path that is not canonical (an empty, "." or ".." element, or a
// leading or trailing "/") is `unresolved` and never mapped to a directory.
// A repeated spec (same path on the same lines) is processed once.
package analyze

import (
	"fmt"
	"go/ast"
	"sort"
	"strconv"
	"strings"
)

// pkgDirInfo — the parsed files of one directory, as import targets.
type pkgDirInfo struct {
	hasFiles    bool            // any parsed file (test files included)
	importable  []*fileCtx      // non-test files of importable packages, sorted by path
	packageName map[string]bool // package names of the files that every configuration compiles
	gatedNames  []string        // package names of the files that depend on the build configuration
}

type importIndex struct {
	dirs map[string]*pkgDirInfo
	// importableDirs is the set of directories (not ".") with importable files;
	// suffixDir probes it with the import path's own suffixes.
	importableDirs map[string]bool
	// outcomes caches classify by import path and whether a go.mod governs the
	// importing file (the only file-dependent input), so a path repeated across
	// files is classified once.
	outcomes map[importKey]importOutcome
}

type importKey struct {
	path     string
	governed bool
	fromRoot string // the go.mod root that governs the importing file (its replace directives apply)
	fromWork string // the go.work root that governs the importing file (if any)
}

func isImportableFile(f *fileCtx) bool {
	return !strings.HasSuffix(f.relativePath, "_test.go") &&
		f.pkgName != "main" && !strings.HasSuffix(f.pkgName, "_test")
}

func newImportIndex(files []*fileCtx) *importIndex {
	idx := &importIndex{dirs: map[string]*pkgDirInfo{}, importableDirs: map[string]bool{}, outcomes: map[importKey]importOutcome{}}
	for _, f := range files {
		if f.f == nil || f.pkgName == "" {
			continue
		}
		info := idx.dirs[f.dir]
		if info == nil {
			info = &pkgDirInfo{packageName: map[string]bool{}}
			idx.dirs[f.dir] = info
		}
		info.hasFiles = true
		if isImportableFile(f) {
			info.importable = append(info.importable, f)
			if f.gated == "" {
				info.packageName[f.pkgName] = true
			} else {
				info.gatedNames = append(info.gatedNames, f.pkgName)
			}
		}
	}
	for dir, info := range idx.dirs {
		// Without a file that every configuration compiles, the gated files decide the names.
		if len(info.packageName) == 0 {
			for _, name := range info.gatedNames {
				info.packageName[name] = true
			}
		}
		sort.Slice(info.importable, func(i, j int) bool {
			return info.importable[i].relativePath < info.importable[j].relativePath
		})
		if len(info.importable) > 0 && dir != "." {
			idx.importableDirs[dir] = true
		}
	}
	return idx
}

// suffixDir — the longest workspace directory (not ".") the import path ends
// with at a path-element boundary, among directories with importable files.
// It probes the set with the import path's own suffixes (one lookup per path
// element, longest first), so its cost does not depend on the directory count.
func (idx *importIndex) suffixDir(importPath string) (string, bool) {
	for start := 0; start < len(importPath); {
		if suffix := importPath[start:]; idx.importableDirs[suffix] {
			return suffix, true
		}
		next := strings.IndexByte(importPath[start:], '/')
		if next < 0 {
			break
		}
		start += next + 1
	}
	return "", false
}

// importOutcome — the decision for one import spec.
type importOutcome struct {
	targets    []*fileCtx // File nodes; empty -> UnknownExternal(importPath)
	resolution string
	ambiguity  *Ambiguity
	rationale  string
}

func firstElementHasDot(importPath string) bool {
	first := importPath
	if i := strings.IndexByte(importPath, '/'); i >= 0 {
		first = importPath[:i]
	}
	return strings.Contains(first, ".")
}

// externalOutcome — a package outside the analysis set (heuristic).
func externalOutcome(importPath, why string) importOutcome {
	text := boundName(importPath)
	return importOutcome{
		resolution: ResolutionHeuristic,
		ambiguity: &Ambiguity{
			Candidates: []string{text},
			Reason:     why + "; the package is represented on an explicit UnknownExternal node (heuristic).",
		},
		rationale: fmt.Sprintf("IMPORTS: '%s' %s; represented on UnknownExternal (heuristic).", text, why),
	}
}

func unresolvedOutcome(importPath, why string) importOutcome {
	return importOutcome{
		resolution: ResolutionUnresolved,
		rationale:  fmt.Sprintf("IMPORTS: '%s' %s; no fabricated target was produced (unresolved).", boundName(importPath), why),
	}
}

// outsideOutcome — no workspace directory is known for the path.
func outsideOutcome(importPath, governed string) importOutcome {
	if !firstElementHasDot(importPath) {
		return externalOutcome(importPath, "has no dot in its first path element, the standard library naming rule ("+governed+")")
	}
	return externalOutcome(importPath, "is not a package of any analyzed module and is a dependency outside the analysis set ("+governed+")")
}

// dirOutcome — the importable files of dir (verified only when allowed and the
// directory holds exactly one importable package name).
func (idx *importIndex) dirOutcome(importPath, dir string, allowVerified bool, how string) importOutcome {
	info := idx.dirs[dir]
	text, dirText := boundName(importPath), boundName(dir)
	if info == nil || !info.hasFiles {
		return externalOutcome(importPath, fmt.Sprintf("resolves to directory '%s' %s, but no source file of it is in the analysis set", dirText, how))
	}
	if len(info.importable) == 0 {
		return unresolvedOutcome(importPath, fmt.Sprintf("resolves to directory '%s' %s, which holds only package main or test files and cannot be imported", dirText, how))
	}
	out := importOutcome{targets: info.importable, resolution: ResolutionHeuristic}
	omitted := 0
	if len(info.importable) > MaxImportTargetFiles {
		out.targets = info.importable[:MaxImportTargetFiles]
		omitted = len(info.importable) - MaxImportTargetFiles
	}
	switch {
	case allowVerified && len(info.packageName) == 1:
		out.resolution = ResolutionVerified
		out.rationale = fmt.Sprintf("IMPORTS: '%s' resolved exactly to directory '%s' %s; the target is a non-test file of package '%s' (verified).",
			text, dirText, how, boundName(info.importable[0].pkgName))
	case len(info.packageName) > 1:
		labels := make([]string, 0, len(info.importable))
		for _, f := range info.importable {
			labels = append(labels, boundName(f.relativePath))
		}
		out.ambiguity = capCandidates(labels).ambiguity(fmt.Sprintf(
			"directory '%s' holds %d importable package names (build-constraint variants); every non-test file is linked (heuristic).", dirText, len(info.packageName)))
		out.rationale = fmt.Sprintf("IMPORTS: '%s' resolved %s to directory '%s' with several package names (heuristic).", text, how, dirText)
	default:
		labels := []string{boundName(info.importable[0].relativePath)}
		out.ambiguity = &Ambiguity{
			Candidates: labels,
			Reason:     fmt.Sprintf("the import path was matched to directory '%s' %s, without go.mod proof of the module path (heuristic).", dirText, how),
		}
		out.rationale = fmt.Sprintf("IMPORTS: '%s' matched directory '%s' %s without go.mod verification (heuristic).", text, dirText, how)
	}
	if omitted > 0 {
		out.rationale += fmt.Sprintf(" Linked the first %d of %d importable files by sorted path; %d omitted.", len(out.targets), len(info.importable), omitted)
	}
	return out
}

func (idx *importIndex) classify(actx *analysisContext, governed bool, fromDir, importPath string) importOutcome {
	fromRoot := ""
	if main := governingRoot(actx.modRoots, fromDir); main != nil {
		fromRoot = main.rootDir
	}
	fromWork := ""
	if work := governingWork(actx.workRoots, fromDir); work != nil {
		fromWork = work.rootDir
	}
	key := importKey{path: importPath, governed: governed, fromRoot: fromRoot, fromWork: fromWork}
	if out, ok := idx.outcomes[key]; ok {
		return out
	}
	out := idx.decide(actx, governed, fromDir, importPath)
	idx.outcomes[key] = out
	return out
}

func (idx *importIndex) decide(actx *analysisContext, governed bool, fromDir, importPath string) importOutcome {
	if importPath == "." || importPath == ".." || strings.HasPrefix(importPath, "./") || strings.HasPrefix(importPath, "../") {
		return unresolvedOutcome(importPath, "is a relative import path, which Go modules do not accept")
	}
	if !isCanonicalImportPath(importPath) {
		return unresolvedOutcome(importPath, "is not a canonical import path (empty, '.' or '..' element, or a leading or trailing '/')")
	}
	if modDir, matched := resolveImportDirWithWork(actx.modRoots, actx.workRoots, fromDir, importPath); matched {
		return idx.dirOutcome(importPath, modDir, true, "through go.mod")
	}
	if governed {
		return outsideOutcome(importPath, "it matches no go.mod module path")
	}
	if dir, ok := idx.suffixDir(importPath); ok {
		return idx.dirOutcome(importPath, dir, false, "by the directory suffix rule")
	}
	return outsideOutcome(importPath, "no go.mod governs the file and no workspace directory matches")
}

// emitImportEdges — one IMPORTS edge per import spec and target (merged by the
// graph builder when two specs reach the same target).
func emitImportEdges(actx *analysisContext, gb *graphBuilder, files []*fileCtx) {
	idx := newImportIndex(files)
	for _, f := range files {
		if f.f == nil {
			continue
		}
		governed := fileHasGoverningModule(actx.modRoots, actx.workRoots, f.dir)
		seen := map[importSpecKey]struct{}{}
		for _, spec := range f.f.Imports {
			if gb.sizeBudget.exceeded {
				return
			}
			emitImportSpec(actx, gb, idx, f, governed, spec, seen)
		}
	}
}

// importSpecKey identifies one import spec of a file: a spec repeated on the
// same lines (e.g. a long one-line import list) adds no information.
type importSpecKey struct {
	path               string
	startLine, endLine int
}

func emitImportSpec(
	actx *analysisContext, gb *graphBuilder, idx *importIndex, f *fileCtx, governed bool,
	spec *ast.ImportSpec, seen map[importSpecKey]struct{},
) {
	importPath, err := strconv.Unquote(spec.Path.Value)
	if err != nil || importPath == "" || importPath == "C" {
		return // malformed literal or the cgo pseudo-package
	}
	span := actx.declSpan(f, spec.Pos(), spec.End())
	key := importSpecKey{path: importPath, startLine: span.StartLine, endLine: span.EndLine}
	if _, duplicate := seen[key]; duplicate {
		return
	}
	seen[key] = struct{}{}
	out := idx.classify(actx, governed, f.dir, importPath)
	evidence := []Evidence{{
		Kind:            EvidenceKindAstSpan,
		Span:            span,
		AnalyzerID:      AnalyzerID,
		AnalyzerVersion: AnalyzerVersion,
		Rationale:       out.rationale,
	}}
	// One evidence record serves every target edge of the spec: key it once.
	evKeys := []string{evidenceKey(evidence[0])}
	from := gb.fileRef(f)
	if len(out.targets) == 0 {
		gb.addEdgeKeyed(Edge{
			Kind:       EdgeImports,
			From:       from,
			To:         NodeRef{Kind: "UnknownExternal", QualifiedName: boundName(importPath)},
			Resolution: out.resolution,
			Evidence:   evidence,
			Ambiguity:  out.ambiguity,
		}, evKeys)
		return
	}
	for _, target := range out.targets {
		resolution, ambiguity, ev, keys := out.resolution, out.ambiguity, evidence, evKeys
		if resolution == ResolutionVerified && !gateCovers(f, target) {
			// A file that depends on the build configuration is not proven to be
			// part of the package (or to import it) in every configuration.
			resolution = ResolutionHeuristic
			reason := fmt.Sprintf("the imported file '%s' depends on the build constraint %s that the importing file '%s' does not carry; the build context is not known (heuristic).", boundName(target.relativePath), gateWhy(f, target), boundName(f.relativePath))
			ambiguity = &Ambiguity{Candidates: []string{boundName(target.relativePath)}, Reason: reason}
			ev = []Evidence{{
				Kind:            EvidenceKindAstSpan,
				Span:            span,
				AnalyzerID:      AnalyzerID,
				AnalyzerVersion: AnalyzerVersion,
				Rationale:       fmt.Sprintf("IMPORTS: '%s' resolves to directory '%s' of the analysis set, but %s", boundName(importPath), boundName(target.dir), reason),
			}}
			keys = []string{evidenceKey(ev[0])}
		}
		gb.addEdgeKeyed(Edge{
			Kind:       EdgeImports,
			From:       from,
			To:         gb.fileRef(target),
			Resolution: resolution,
			Evidence:   ev,
			Ambiguity:  ambiguity,
		}, keys)
	}
}
