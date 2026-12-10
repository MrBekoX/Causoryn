// buildctx.go — which files of a package depend on the build configuration, and
// which test files `go test ./...` never collects.
//
// The worker has no build context (GOOS, GOARCH, tags, cgo), so it never
// decides which of several configuration-gated declarations is compiled. A file
// is *gated* when its membership in the package depends on the configuration:
//   - its name ends in a known GOOS and/or GOARCH suffix (`go/build`
//     `goodOSArchFile`: the part after the first `_`, a trailing `_test` removed);
//   - its leading comments hold a `//go:build` line or a legacy `// +build` line
//     (`go/build` `parseFileHeader`/`shouldBuild`), whatever the expression says:
//     `ignore`, `tools`, `integration`, `linux` and `!windows` all gate it;
//   - it imports the pseudo-package "C" (cgo files are compiled only with CGO_ENABLED=1).
//
// A gated file is not trusted as a package member (tests, package names). Whether a
// fact between two files keeps its resolution is decided by their gate sets
// (gateset.go); a declaration that several competing files of one package declare
// under one name is ambiguous.
package analyze

import (
	"path"
	"strings"
)

// Reasons a file is gated (also the wording of the rationales).
const (
	gateFileName  = "its file name has a GOOS or GOARCH suffix"
	gateBuildLine = "it has a //go:build or // +build line"
	gateCgo       = "it imports \"C\" (cgo)"
	gateTestDir   = "its directory is skipped by the ./... pattern"
)

// knownOS and knownArch are the lists of go/build (internal/syslist) at go1.26.
var knownOS = map[string]bool{
	"aix": true, "android": true, "darwin": true, "dragonfly": true, "freebsd": true,
	"hurd": true, "illumos": true, "ios": true, "js": true, "linux": true, "nacl": true,
	"netbsd": true, "openbsd": true, "plan9": true, "solaris": true, "wasip1": true,
	"windows": true, "zos": true,
}

var knownArch = map[string]bool{
	"386": true, "amd64": true, "amd64p32": true, "arm": true, "armbe": true, "arm64": true,
	"arm64be": true, "loong64": true, "mips": true, "mipsle": true, "mips64": true,
	"mips64le": true, "mips64p32": true, "mips64p32le": true, "ppc": true, "ppc64": true,
	"ppc64le": true, "riscv": true, "riscv64": true, "s390": true, "s390x": true,
	"sparc": true, "sparc64": true, "wasm": true,
}

// hasOSArchSuffix — go/build `goodOSArchFile` without evaluating the tags: the
// file name carries a GOOS and/or GOARCH element.
func hasOSArchSuffix(relativePath string) bool {
	name := path.Base(relativePath)
	name, _, _ = strings.Cut(name, ".")
	i := strings.Index(name, "_")
	if i < 0 {
		return false
	}
	l := strings.Split(name[i:], "_")
	if n := len(l); n > 0 && l[n-1] == "test" {
		l = l[:n-1]
	}
	n := len(l)
	if n >= 2 && knownOS[l[n-2]] && knownArch[l[n-1]] {
		return true
	}
	return n >= 1 && (knownOS[l[n-1]] || knownArch[l[n-1]])
}

// hasBuildLine — the leading run of comments and blank lines of the source
// holds a `//go:build` line or a `// +build` line (go/build parseFileHeader).
func hasBuildLine(content string) bool {
	inSlashStar := false
	for rest := content; len(rest) > 0; {
		line := rest
		if i := strings.IndexByte(rest, '\n'); i >= 0 {
			line, rest = rest[:i], rest[i+1:]
		} else {
			rest = ""
		}
		line = strings.TrimSpace(line)
		for len(line) > 0 {
			if inSlashStar {
				i := strings.Index(line, "*/")
				if i < 0 {
					line = ""
					break
				}
				inSlashStar = false
				line = strings.TrimSpace(line[i+2:])
				continue
			}
			switch {
			case strings.HasPrefix(line, "//"):
				if isBuildDirective(line) {
					return true
				}
				line = ""
			case strings.HasPrefix(line, "/*"):
				inSlashStar = true
				line = strings.TrimSpace(line[2:])
			default:
				return false // the package clause or other code: the header is over
			}
		}
	}
	return false
}

// isBuildDirective — `//go:build <expr>` or a legacy `// +build <tags>` line.
func isBuildDirective(line string) bool {
	if strings.HasPrefix(line, "//go:build") {
		rest := line[len("//go:build"):]
		return rest == "" || rest[0] == ' ' || rest[0] == '\t'
	}
	body := strings.TrimSpace(strings.TrimPrefix(line, "//"))
	if !strings.HasPrefix(body, "+build") {
		return false
	}
	rest := body[len("+build"):]
	return rest == "" || rest[0] == ' ' || rest[0] == '\t'
}

// gateReason — why the file is gated ("" when it is not): the first reason found.
func gateReason(relativePath, content string, importsC bool) string {
	switch {
	case hasOSArchSuffix(relativePath):
		return gateFileName
	case hasBuildLine(content):
		return gateBuildLine
	case importsC:
		return gateCgo
	}
	return ""
}

// skippedByPackagePattern — the file lies in a directory that the `./...`
// pattern never enters: `testdata`, a name starting with `_` or `.`, `vendor`
// (go help packages; cmd/go/internal/search), or a directory that an `ignore`
// directive of the governing go.mod excludes (cmd/go/internal/modload/search.go).
func skippedByPackagePattern(relativePath string, modRoots []goModRoot) bool {
	dir := path.Dir(strings.ReplaceAll(relativePath, "\\", "/"))
	if dir == "." || dir == "" {
		return false
	}
	for _, element := range strings.Split(dir, "/") {
		if element == "testdata" || element == "vendor" || strings.HasPrefix(element, "_") || (strings.HasPrefix(element, ".") && element != "." && element != "..") {
			return true
		}
	}
	if root := governingRoot(modRoots, dir); root != nil && len(root.ignores) > 0 {
		rel := dir
		if root.rootDir != "." {
			rel = strings.TrimPrefix(dir, root.rootDir)
		}
		return shouldIgnoreDir(root.ignores, rel)
	}
	return false
}

// shouldIgnoreDir — cmd/go/internal/search `IgnorePatterns.ShouldIgnore`: rel is the
// directory relative to the module root. A pattern `./x` ignores the directory x at the
// module root and everything below it; a pattern `x` ignores any directory named x (a
// slash-separated sequence of elements) at any depth. Wildcards are not supported.
func shouldIgnoreDir(patterns []string, rel string) bool {
	if rel == "" || rel == "." || rel == "/" {
		return false
	}
	rel = normalizeIgnorePath(rel)
	for _, pattern := range patterns {
		body, isRelative := strings.CutPrefix(pattern, "./")
		body = normalizeIgnorePath(body)
		if isRelative && strings.HasPrefix(rel, body) {
			return true
		}
		if !isRelative && strings.Contains(rel, body) {
			return true
		}
	}
	return false
}

// normalizeIgnorePath adds a slash to the front and the end of the path.
func normalizeIgnorePath(p string) string {
	if !strings.HasPrefix(p, "/") {
		p = "/" + p
	}
	if !strings.HasSuffix(p, "/") {
		p += "/"
	}
	return p
}
