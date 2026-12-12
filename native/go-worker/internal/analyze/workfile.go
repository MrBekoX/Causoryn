// workfile.go — Go workspace (go.work) directive parsing (`use`, `replace`, `go`)
// and workspace-aware import directory resolution.
package analyze

import (
	"path"
	"sort"
	"strings"
)

// goWorkRoot represents one parsed `go.work` workspace file.
type goWorkRoot struct {
	rootDir  string             // normalized directory holding go.work ("." for root)
	useDirs  []string           // normalized workspace-relative directories listed by `use`
	useSet   map[string]bool    // membership lookup for useDirs
	replaces []replaceDirective // `replace` directives (override go.mod replaces)
	goMinor  int                // minor version of `go 1.N`; 0 when absent
}

func isGoWorkPath(relPath string) bool {
	return path.Base(strings.ReplaceAll(relPath, "\\", "/")) == "go.work"
}

func (w *goWorkRoot) governsDir(dir string) bool {
	if !dirIsUnderRoot(dir, w.rootDir) {
		return false
	}
	if len(w.useDirs) == 0 {
		return true
	}
	for _, u := range w.useDirs {
		if dirIsUnderRoot(dir, u) {
			return true
		}
	}
	return false
}

// parseWorkFiles extracts every `go.work` entry from moduleFiles.
func parseWorkFiles(moduleFiles []ModuleFile) []goWorkRoot {
	var roots []goWorkRoot
	for _, mf := range moduleFiles {
		if !isGoWorkPath(mf.RelativePath) {
			continue
		}
		workDir := pkgDirOf(mf.RelativePath)
		useDirs, useSet := parseGoWorkUses(workDir, mf.Content)
		roots = append(roots, goWorkRoot{
			rootDir:  workDir,
			useDirs:  useDirs,
			useSet:   useSet,
			replaces: parseGoModReplaces(mf.Content),
			goMinor:  parseGoModGoMinor(mf.Content),
		})
	}
	sort.Slice(roots, func(i, j int) bool {
		if len(roots[i].rootDir) != len(roots[j].rootDir) {
			return len(roots[i].rootDir) > len(roots[j].rootDir)
		}
		return roots[i].rootDir < roots[j].rootDir
	})
	return roots
}

// parseGoWorkUses reads `use` directives of a go.work (single-line or
// parenthesised block) and normalizes each relative directory against workDir.
func parseGoWorkUses(workDir, content string) ([]string, map[string]bool) {
	var dirs []string
	seen := map[string]bool{}
	inBlock := false
	addPath := func(raw string) {
		p := unquoteField(raw)
		if p == "" || strings.HasPrefix(p, "/") {
			return
		}
		cleaned := path.Clean(path.Join(workDir, p))
		if cleaned == ".." || strings.HasPrefix(cleaned, "../") {
			return
		}
		if !seen[cleaned] {
			seen[cleaned] = true
			dirs = append(dirs, cleaned)
		}
	}
	for _, rawLine := range strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(stripLineCommentOutsideQuotes(rawLine))
		if line == "" {
			continue
		}
		switch {
		case inBlock && line == ")":
			inBlock = false
			continue
		case inBlock:
			if strings.HasSuffix(line, ")") {
				line = strings.TrimSpace(strings.TrimSuffix(line, ")"))
				inBlock = false
				if line == "" {
					continue
				}
			}
		case strings.HasPrefix(line, "use") && strings.HasPrefix(strings.TrimSpace(line[len("use"):]), "(") &&
			(len(line) == len("use") || line[len("use")] == ' ' || line[len("use")] == '\t' || line[len("use")] == '('):
			inBlock = true
			rest := strings.TrimSpace(strings.TrimSpace(line[len("use"):])[1:])
			if rest == "" {
				continue
			}
			if strings.HasSuffix(rest, ")") {
				inBlock = false
				rest = strings.TrimSpace(strings.TrimSuffix(rest, ")"))
				if rest == "" {
					continue
				}
			}
			line = rest
		case strings.HasPrefix(line, "use") && len(line) > len("use") && (line[len("use")] == ' ' || line[len("use")] == '\t'):
			line = strings.TrimSpace(line[len("use"):])
		default:
			continue
		}
		for _, field := range splitModFields(line) {
			addPath(field)
		}
	}
	sort.Strings(dirs)
	return dirs, seen
}

// governingWork returns the deepest go.work workspace governing dir.
func governingWork(workRoots []goWorkRoot, dir string) *goWorkRoot {
	var best *goWorkRoot
	for i := range workRoots {
		w := &workRoots[i]
		if w.governsDir(dir) && (best == nil || len(w.rootDir) > len(best.rootDir)) {
			best = w
		}
	}
	return best
}

// fileHasGoverningModule reports whether fileDir lies under any provided go.mod or go.work.
func fileHasGoverningModule(modRoots []goModRoot, workRoots []goWorkRoot, fileDir string) bool {
	return fileHasGoverningGoMod(modRoots, fileDir) || governingWork(workRoots, fileDir) != nil
}

// resolveReplaceDirectives matches importPath against a list of replace directives
// anchored at baseRoot. When handled is true, the caller must use (dir, matched)
// without falling through (non-local or conflicting replaces return ("", false, true)).
func resolveReplaceDirectives(baseRoot string, replaces []replaceDirective, importPath string) (dir string, matched bool, handled bool) {
	bestLen := -1
	var bestMatches []replaceDirective
	for _, r := range replaces {
		if importPath == r.oldPath || strings.HasPrefix(importPath, r.oldPath+"/") {
			if len(r.oldPath) > bestLen {
				bestLen = len(r.oldPath)
				bestMatches = []replaceDirective{r}
			} else if len(r.oldPath) == bestLen {
				bestMatches = append(bestMatches, r)
			}
		}
	}
	if len(bestMatches) == 0 {
		return "", false, false
	}
	resolvedDir := ""
	for i, r := range bestMatches {
		if !r.local || strings.HasPrefix(r.newPath, "/") {
			return "", false, true
		}
		base := path.Clean(path.Join(baseRoot, r.newPath))
		if base == ".." || strings.HasPrefix(base, "../") {
			return "", false, true
		}
		candidate := base
		if importPath != r.oldPath {
			candidate = path.Join(base, importPath[len(r.oldPath)+1:])
		}
		if i == 0 {
			resolvedDir = candidate
		} else if candidate != resolvedDir {
			// Conflicting versioned replace targets for the same module path: stay honest.
			return "", false, true
		}
	}
	return resolvedDir, true, true
}

func resolveUniqueByGoMod(modRoots []goModRoot, importPath string) (string, bool) {
	dir, matched := resolveImportDirByGoMod(modRoots, importPath)
	if !matched {
		return "", false
	}
	// Two modules of the workspace with the same module path: which one the build uses is not known.
	owners := 0
	ownerPath := modulePathOf(modRoots, importPath)
	for _, mr := range modRoots {
		if mr.modulePath == ownerPath {
			owners++
		}
	}
	if owners > 1 {
		return "", false
	}
	return dir, true
}

// resolveImportDirWithWork resolves an import from fromDir using go.work
// directives (when a go.work governs fromDir) followed by go.mod replaces and
// workspace module roots.
func resolveImportDirWithWork(modRoots []goModRoot, workRoots []goWorkRoot, fromDir, importPath string) (string, bool) {
	if !isCanonicalImportPath(importPath) {
		return "", false
	}
	work := governingWork(workRoots, fromDir)
	if work != nil {
		if dir, matched, handled := resolveReplaceDirectives(work.rootDir, work.replaces, importPath); handled {
			return dir, matched
		}
	}
	if main := governingRoot(modRoots, fromDir); main != nil {
		if dir, matched, handled := resolveReplaceDirectives(main.rootDir, main.replaces, importPath); handled {
			return dir, matched
		}
	}
	if work != nil && len(work.useSet) > 0 {
		var usedMods []goModRoot
		for _, mr := range modRoots {
			if work.useSet[mr.rootDir] {
				usedMods = append(usedMods, mr)
			}
		}
		if dir, ok := resolveUniqueByGoMod(usedMods, importPath); ok {
			return dir, true
		}
	}
	return resolveUniqueByGoMod(modRoots, importPath)
}
