// modules.go — go.mod parsing and module/import directory resolution.
package analyze

import (
	"path"
	"sort"
	"strconv"
	"strings"
)

// pkgKey — Go paket kimliği: normalize edilmiş dizin yolu ("." kök için) + package adı.
// Aynı dizindeki çok-dosyalı Go paketleri aynı pkgKey'i paylaşır; farklı
// dizinlerdeki iki `package main` veya aynı adlı alt paketler ayrı tutulur.
type pkgKey struct {
	dir  string
	name string
}

type importSpec struct {
	id         int    // unique per registered import (deterministic; cache key)
	localName  string // yerel ad (alias veya son yol segmenti)
	importPath string // tırnaksız tam import yolu
	aliased    bool   // açık alias verilmişse true
	// Computed once per import, not once per call (the import path is written
	// once in the file but quoted by every call through it).
	pathText   string // boundName(importPath)
	modDir     string // directory the import path resolves to through go.mod
	modMatched bool   // the import path matched a go.mod module path
	modDirText string // boundName(modDir)
}

// newImportSpec resolves an import through the go.mod roots once.
func newImportSpec(id int, localName, importPath string, aliased bool, modRoots []goModRoot) importSpec {
	modDir, modMatched := resolveImportDirByGoMod(modRoots, importPath)
	return importSpec{
		id:         id,
		localName:  localName,
		importPath: importPath,
		aliased:    aliased,
		pathText:   boundName(importPath),
		modDir:     modDir,
		modMatched: modMatched,
		modDirText: boundName(modDir),
	}
}

type goModRoot struct {
	modulePath string
	rootDir    string
}

func pkgDirOf(relPath string) string {
	dir := path.Dir(strings.ReplaceAll(relPath, "\\", "/"))
	if dir == "" || dir == "/" {
		return "."
	}
	return dir
}

func stripLineCommentOutsideQuotes(line string) string {
	inQuote := false
	escaped := false
	for i := 0; i < len(line); i++ {
		ch := line[i]
		if escaped {
			escaped = false
			continue
		}
		if ch == '\\' && inQuote {
			escaped = true
			continue
		}
		if ch == '"' {
			inQuote = !inQuote
			continue
		}
		if !inQuote && ch == '/' && i+1 < len(line) && line[i+1] == '/' {
			return line[:i]
		}
	}
	return line
}

func parseGoModModulePath(content string) string {
	normalized := strings.ReplaceAll(content, "\r\n", "\n")
	for _, rawLine := range strings.Split(normalized, "\n") {
		line := strings.TrimSpace(stripLineCommentOutsideQuotes(rawLine))
		if !strings.HasPrefix(line, "module") {
			continue
		}
		rest := line[len("module"):]
		if len(rest) == 0 || (rest[0] != ' ' && rest[0] != '\t') {
			continue
		}
		rest = strings.TrimSpace(rest)
		if rest == "" {
			continue
		}
		var modPath string
		if strings.HasPrefix(rest, "\"") {
			endIdx := strings.IndexByte(rest[1:], '"')
			if endIdx < 0 {
				continue
			}
			unquoted, err := strconv.Unquote(rest[:endIdx+2])
			if err != nil {
				continue
			}
			modPath = unquoted
		} else {
			fields := strings.Fields(rest)
			if len(fields) == 0 {
				continue
			}
			modPath = fields[0]
		}
		modPath = strings.TrimRight(strings.TrimSpace(modPath), "/")
		if modPath != "" {
			return modPath
		}
	}
	return ""
}

func parseModuleFiles(moduleFiles []ModuleFile) []goModRoot {
	var roots []goModRoot
	for _, mf := range moduleFiles {
		modPath := parseGoModModulePath(mf.Content)
		if modPath == "" {
			continue
		}
		roots = append(roots, goModRoot{
			modulePath: modPath,
			rootDir:    pkgDirOf(mf.RelativePath),
		})
	}
	// Uzun modül yolu öneki önce gelir (iç içe go.mod modülleri için deterministik).
	sort.Slice(roots, func(i, j int) bool {
		if len(roots[i].modulePath) != len(roots[j].modulePath) {
			return len(roots[i].modulePath) > len(roots[j].modulePath)
		}
		if roots[i].modulePath != roots[j].modulePath {
			return roots[i].modulePath < roots[j].modulePath
		}
		return roots[i].rootDir < roots[j].rootDir
	})
	return roots
}

// isCanonicalImportPath — a non-empty import path with no leading or trailing
// "/" and no empty, "." or ".." element. Go rejects every other form, so such a
// path is never mapped to a directory.
func isCanonicalImportPath(importPath string) bool {
	if importPath == "" {
		return false
	}
	for rest := importPath; ; {
		element, tail, more := strings.Cut(rest, "/")
		if element == "" || element == "." || element == ".." {
			return false
		}
		if !more {
			return true
		}
		rest = tail
	}
}

// ownedByDeeperModule — dir lies inside a module whose go.mod sits deeper than
// mr's: that module owns the directory, the outer module path does not reach it.
func ownedByDeeperModule(modRoots []goModRoot, mr goModRoot, dir string) bool {
	for _, other := range modRoots {
		if len(other.rootDir) > len(mr.rootDir) &&
			dirIsUnderRoot(other.rootDir, mr.rootDir) &&
			dirIsUnderRoot(dir, other.rootDir) {
			return true
		}
	}
	return false
}

func resolveImportDirByGoMod(modRoots []goModRoot, importPath string) (string, bool) {
	if !isCanonicalImportPath(importPath) {
		return "", false
	}
	for _, mr := range modRoots {
		var dir string
		switch {
		case importPath == mr.modulePath:
			dir = mr.rootDir
		case strings.HasPrefix(importPath, mr.modulePath+"/"):
			sub := importPath[len(mr.modulePath)+1:]
			if mr.rootDir == "." {
				dir = sub
			} else {
				dir = path.Join(mr.rootDir, sub)
			}
		default:
			continue
		}
		if ownedByDeeperModule(modRoots, mr, dir) {
			continue
		}
		return dir, true
	}
	return "", false
}

func dirIsUnderRoot(dir, rootDir string) bool {
	if rootDir == "." {
		return true
	}
	return dir == rootDir || strings.HasPrefix(dir, rootDir+"/")
}

func fileHasGoverningGoMod(modRoots []goModRoot, fileDir string) bool {
	for _, mr := range modRoots {
		if dirIsUnderRoot(fileDir, mr.rootDir) {
			return true
		}
	}
	return false
}
