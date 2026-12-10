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
func newImportSpec(id int, localName, importPath string, aliased bool, modRoots []goModRoot, fromDir string) importSpec {
	modDir, modMatched := resolveImportDir(modRoots, fromDir, importPath)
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
	replaces   []replaceDirective
	ignores    []string // the paths of the `ignore` directives (Go 1.25+), as written
	goMinor    int      // minor version of the `go` line (1.N); 0 when absent
}

// replaceDirective — one `replace old [version] => new [version]` of a go.mod.
// A local replacement (a path that starts with `./`, `../` or `/`) points at a
// directory; any other replacement is another module version.
type replaceDirective struct {
	oldPath string
	newPath string
	local   bool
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
			replaces:   parseGoModReplaces(mf.Content),
			ignores:    parseGoModIgnores(mf.Content),
			goMinor:    parseGoModGoMinor(mf.Content),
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

// parseGoModGoMinor — N of the `go 1.N[.P]` directive of a go.mod (0 when there is none).
func parseGoModGoMinor(content string) int {
	for _, rawLine := range strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n") {
		fields := strings.Fields(stripLineCommentOutsideQuotes(rawLine))
		if len(fields) != 2 || fields[0] != "go" {
			continue
		}
		rest, ok := strings.CutPrefix(fields[1], "1.")
		if !ok {
			return 0
		}
		digits := 0
		for digits < len(rest) && rest[digits] >= '0' && rest[digits] <= '9' {
			digits++
		}
		minor, err := strconv.Atoi(rest[:digits])
		if err != nil || digits == 0 {
			return 0
		}
		return minor
	}
	return 0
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

// parseGoModReplaces reads the `replace` directives of a go.mod (a single line
// or a parenthesised block; `go help mod`, "go.mod files").
func parseGoModReplaces(content string) []replaceDirective {
	var out []replaceDirective
	inBlock := false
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
		case strings.HasPrefix(line, "replace") && strings.HasPrefix(strings.TrimSpace(line[len("replace"):]), "("):
			inBlock = true
			continue
		case strings.HasPrefix(line, "replace") && len(line) > len("replace") && (line[len("replace")] == ' ' || line[len("replace")] == '\t'):
			line = strings.TrimSpace(line[len("replace"):])
		default:
			continue
		}
		left, right, found := strings.Cut(line, "=>")
		if !found {
			continue
		}
		oldFields, newFields := strings.Fields(left), strings.Fields(right)
		if len(oldFields) == 0 || len(newFields) == 0 {
			continue
		}
		oldPath, newPath := unquoteField(oldFields[0]), unquoteField(newFields[0])
		local := strings.HasPrefix(newPath, "./") || strings.HasPrefix(newPath, "../") || strings.HasPrefix(newPath, "/") || newPath == "." || newPath == ".."
		out = append(out, replaceDirective{oldPath: oldPath, newPath: newPath, local: local})
	}
	return out
}

// parseGoModIgnores reads the `ignore` directives of a go.mod (Go 1.25+): a single
// line `ignore ./legacy`, or a parenthesised block with one path per line. A path may
// be quoted. The paths are returned as written.
func parseGoModIgnores(content string) []string {
	var out []string
	inBlock := false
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
		case strings.HasPrefix(line, "ignore") && strings.HasPrefix(strings.TrimSpace(line[len("ignore"):]), "(") && (len(line) == len("ignore") || line[len("ignore")] == ' ' || line[len("ignore")] == '\t' || line[len("ignore")] == '('):
			inBlock = true
			if rest := strings.TrimSpace(strings.TrimSpace(line[len("ignore"):])[1:]); rest != "" && rest != ")" {
				line = rest // `ignore ( ./a`: a path on the opening line is not valid go.mod; read it anyway
			} else {
				if rest == ")" {
					inBlock = false
				}
				continue
			}
		case strings.HasPrefix(line, "ignore") && len(line) > len("ignore") && (line[len("ignore")] == ' ' || line[len("ignore")] == '\t'):
			line = strings.TrimSpace(line[len("ignore"):])
		default:
			continue
		}
		for _, field := range splitModFields(line) {
			out = append(out, unquoteField(field))
		}
	}
	return out
}

// splitModFields splits a go.mod line at white space outside quotes (a quoted path may
// hold a space).
func splitModFields(line string) []string {
	var out []string
	start, quote := -1, byte(0)
	for i := 0; i < len(line); i++ {
		ch := line[i]
		switch {
		case quote != 0:
			if ch == '\\' && quote == '"' {
				i++
			} else if ch == quote {
				quote = 0
			}
		case ch == '"' || ch == '`':
			quote = ch
			if start < 0 {
				start = i
			}
		case ch == ' ' || ch == '\t':
			if start >= 0 {
				out = append(out, line[start:i])
				start = -1
			}
		default:
			if start < 0 {
				start = i
			}
		}
	}
	if start >= 0 {
		out = append(out, line[start:])
	}
	return out
}

func unquoteField(field string) string {
	if unquoted, err := strconv.Unquote(field); err == nil {
		return unquoted
	}
	return field
}

// governingRoot — the module whose go.mod governs the directory: the deepest
// go.mod root that contains it.
func governingRoot(modRoots []goModRoot, dir string) *goModRoot {
	var best *goModRoot
	for i := range modRoots {
		mr := &modRoots[i]
		if dirIsUnderRoot(dir, mr.rootDir) && (best == nil || len(mr.rootDir) > len(best.rootDir)) {
			best = mr
		}
	}
	return best
}

// resolveImportDir — the workspace directory that an import of the file in
// fromDir resolves to. The `replace` directives of the module that governs the
// importing file decide first: a local replacement names the directory, any
// other replacement points outside the workspace. Without one, a module path
// that two go.mod files of the workspace declare is ambiguous (the build uses
// the replacement or the module cache, which the worker does not follow).
func resolveImportDir(modRoots []goModRoot, fromDir, importPath string) (string, bool) {
	if !isCanonicalImportPath(importPath) {
		return "", false
	}
	if main := governingRoot(modRoots, fromDir); main != nil {
		var best *replaceDirective
		for i := range main.replaces {
			r := &main.replaces[i]
			if (importPath == r.oldPath || strings.HasPrefix(importPath, r.oldPath+"/")) && (best == nil || len(r.oldPath) > len(best.oldPath)) {
				best = r
			}
		}
		if best != nil {
			if !best.local || strings.HasPrefix(best.newPath, "/") {
				return "", false
			}
			base := path.Clean(path.Join(main.rootDir, best.newPath))
			if base == ".." || strings.HasPrefix(base, "../") {
				return "", false
			}
			if importPath == best.oldPath {
				return base, true
			}
			return path.Join(base, importPath[len(best.oldPath)+1:]), true
		}
	}
	dir, matched := resolveImportDirByGoMod(modRoots, importPath)
	if !matched {
		return "", false
	}
	// Two modules of the workspace with the same module path: which one the build uses is not known.
	owners := 0
	for _, mr := range modRoots {
		if mr.modulePath == modulePathOf(modRoots, importPath) {
			owners++
		}
	}
	if owners > 1 {
		return "", false
	}
	return dir, true
}

// modulePathOf — the longest module path of the workspace that importPath equals
// or lies below.
func modulePathOf(modRoots []goModRoot, importPath string) string {
	best := ""
	for _, mr := range modRoots {
		if (importPath == mr.modulePath || strings.HasPrefix(importPath, mr.modulePath+"/")) && len(mr.modulePath) > len(best) {
			best = mr.modulePath
		}
	}
	return best
}
