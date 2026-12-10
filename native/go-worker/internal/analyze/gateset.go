// gateset.go — the build-constraint terms that gate a file, and the one rule that
// decides when a fact between two files keeps its resolution.
//
// Rule (the worker has no build context and evaluates no boolean logic):
//
//	A fact from a source file S to a declaration in a file T holds in every
//	configuration in which S exists when G(T) is a subset of G(S).
//
// G(x) is the set of normalised terms that gate the file x, read the way go/build
// reads them:
//   - the `//go:build` expression (or, when the file has none, every `// +build`
//     line), split at its top-level `&&` (a `// +build` line is a conjunction of
//     lines); every other sub-expression is one term, compared as text;
//   - the `_GOOS`, `_GOARCH` and `_GOOS_GOARCH` file name suffixes (`goodOSArchFile`),
//     each one a term with the spelling of the tag (`linux`, `amd64`);
//   - `import "C"`: the term `cgo` (a cgo file is compiled only when cgo is enabled).
//
// An ungated file has the empty set. Terms are compared as text only: `a || b`
// and `b || a` are different terms, so the subset test can lose a true fact but
// never invents one.
//
// Two narrowings that the official source defines exactly:
//   - file name suffixes are exclusive: two different GOOS values (or two different
//     GOARCH values) never build together, except the pairs that `matchTag` maps
//     (android/linux, illumos/solaris, ios/darwin);
//   - a `go1.N` term with N at most the minor version of the `go` line of the
//     governing go.mod (1.21 or later) is always true (the toolchain that builds the
//     module is at least that version) and is dropped from the set.
package analyze

import (
	"go/build/constraint"
	"path"
	"sort"
	"strconv"
	"strings"
)

// buildGate — what gates one file.
type buildGate struct {
	terms []string // sorted, unique; empty when the file is not gated by a term
	goos  string   // the GOOS of the file name suffix ("" when it has none)
	arch  string   // the GOARCH of the file name suffix
}

// nameGate — the GOOS and GOARCH of the file name suffix (go/build goodOSArchFile).
func nameGate(relativePath string) (goos, goarch string) {
	name := path.Base(relativePath)
	name, _, _ = strings.Cut(name, ".")
	i := strings.Index(name, "_")
	if i < 0 {
		return "", ""
	}
	l := strings.Split(name[i:], "_")
	if n := len(l); n > 0 && l[n-1] == "test" {
		l = l[:n-1]
	}
	n := len(l)
	switch {
	case n >= 2 && knownOS[l[n-2]] && knownArch[l[n-1]]:
		return l[n-2], l[n-1]
	case n >= 1 && knownOS[l[n-1]]:
		return l[n-1], ""
	case n >= 1 && knownArch[l[n-1]]:
		return "", l[n-1]
	}
	return "", ""
}

// fileGate — G(file). goMinor is the minor version of the `go` line of the
// governing go.mod (0 when unknown).
func fileGate(relativePath, content string, importsC bool, goMinor int) buildGate {
	goos, goarch := nameGate(relativePath)
	set := map[string]bool{}
	if goos != "" {
		set[goos] = true
	}
	if goarch != "" {
		set[goarch] = true
	}
	for _, term := range headerTerms(content) {
		set[term] = true
	}
	if importsC {
		set["cgo"] = true
	}
	g := buildGate{goos: goos, arch: goarch}
	for term := range set {
		if minor, ok := releaseTag(term); ok && goMinor >= 21 && minor <= goMinor {
			continue // always true: the toolchain is at least the go line's version
		}
		g.terms = append(g.terms, term)
	}
	sort.Strings(g.terms)
	return g
}

// releaseTag — the N of a `go1.N` term.
func releaseTag(term string) (int, bool) {
	rest, ok := strings.CutPrefix(term, "go1.")
	if !ok || rest == "" || len(rest) > 4 {
		return 0, false
	}
	n, err := strconv.Atoi(rest)
	if err != nil || n < 1 || strconv.Itoa(n) != rest {
		return 0, false
	}
	return n, true
}

// compatibleOS — GOOS pairs that one toolchain build can both match
// (`matchTag` maps android to linux, illumos to solaris, ios to darwin).
func compatibleOS(a, b string) bool {
	switch {
	case a == "android" && b == "linux", a == "linux" && b == "android",
		a == "illumos" && b == "solaris", a == "solaris" && b == "illumos",
		a == "ios" && b == "darwin", a == "darwin" && b == "ios":
		return true
	}
	return false
}

// gateCovers — G(t) is a subset of G(s): t exists wherever s exists.
func gateCovers(s, t *fileCtx) bool {
	if len(t.gate.terms) == 0 {
		return true
	}
	if len(t.gate.terms) > len(s.gate.terms) {
		return false
	}
	have := make(map[string]bool, len(s.gate.terms))
	for _, term := range s.gate.terms {
		have[term] = true
	}
	for _, term := range t.gate.terms {
		if !have[term] {
			return false
		}
	}
	return true
}

// gateExcludes — the file name suffixes of s and t name different GOOS values (or
// different GOARCH values) that never build together, so t never competes with s.
func gateExcludes(s, t *fileCtx) bool {
	if a, b := s.gate.goos, t.gate.goos; a != "" && b != "" && a != b && !compatibleOS(a, b) {
		return true
	}
	a, b := s.gate.arch, t.gate.arch
	return a != "" && b != "" && a != b
}

// gateWhy — the terms of t that the terms of s do not include.
func gateWhy(s, t *fileCtx) string {
	have := map[string]bool{}
	for _, term := range s.gate.terms {
		have[term] = true
	}
	var missing []string
	for _, term := range t.gate.terms {
		if !have[term] {
			missing = append(missing, term)
		}
	}
	return boundName(strings.Join(missing, ", "))
}

// firstGate — the reason a route is configuration-dependent: current when set, else the
// build constraints of f ("" when f is not gated). Routes use it to carry the first
// gated file on the way to a router (package variable, helper call site).
func firstGate(current string, f *fileCtx) string {
	if current != "" || len(f.gate.terms) == 0 {
		return current
	}
	return "the file '" + boundName(f.relativePath) + "' has the build constraint " + boundName(strings.Join(f.gate.terms, ", "))
}

// parseBuildHeader — the `//go:build` line of the header and the header's
// `// +build` lines, as go/build parseFileHeader reads them. multiple is set when
// the header holds two `//go:build` lines (go/build rejects the file).
func parseBuildHeader(content string) (goBuild string, plusBuild []string, multiple bool) {
	end := 0
	rest := content
	ended := false       // found a line that is neither blank nor `//`
	inSlashStar := false // inside a /* */ comment
	consumed := 0
scan:
	for len(rest) > 0 {
		line := rest
		if i := strings.IndexByte(line, '\n'); i >= 0 {
			line, rest = line[:i], rest[i+1:]
		} else {
			rest = ""
		}
		consumed = len(content) - len(rest)
		line = strings.TrimSpace(line)
		if line == "" && !ended {
			end = consumed
			continue
		}
		if !strings.HasPrefix(line, "//") {
			ended = true
		}
		if !inSlashStar && strings.HasPrefix(line, "//go:build") {
			tail := line[len("//go:build"):]
			if tail == "" || len(strings.TrimSpace(tail)) < len(tail) {
				if goBuild != "" {
					return "", nil, true
				}
				goBuild = line
			}
		}
		for len(line) > 0 {
			if inSlashStar {
				i := strings.Index(line, "*/")
				if i < 0 {
					continue scan
				}
				inSlashStar = false
				line = strings.TrimSpace(line[i+2:])
				continue
			}
			if strings.HasPrefix(line, "//") {
				continue scan
			}
			if strings.HasPrefix(line, "/*") {
				inSlashStar = true
				line = strings.TrimSpace(line[2:])
				continue
			}
			break scan // non-comment text
		}
	}
	if goBuild != "" {
		return goBuild, nil, false
	}
	for _, raw := range strings.Split(content[:end], "\n") {
		line := strings.TrimSpace(raw)
		if strings.HasPrefix(line, "//") && strings.Contains(line, "+build") && constraint.IsPlusBuild(line) {
			plusBuild = append(plusBuild, line)
		}
	}
	return "", plusBuild, false
}

// headerTerms — the terms of the build constraints in the header of content.
func headerTerms(content string) []string {
	if !strings.Contains(content, "build") {
		return nil
	}
	goBuild, plusBuild, multiple := parseBuildHeader(content)
	if multiple {
		return []string{"multiple //go:build lines"}
	}
	var terms []string
	if goBuild != "" {
		expr, err := constraint.Parse(goBuild)
		if err != nil {
			return []string{boundName(goBuild)} // go/build rejects the file: one opaque term
		}
		return appendConjuncts(terms, expr)
	}
	for _, line := range plusBuild {
		if expr, err := constraint.Parse(line); err == nil { // go/build skips a line that does not parse
			terms = appendConjuncts(terms, expr)
		}
	}
	return terms
}

// appendConjuncts — the top-level `&&` operands of expr, as normalised text.
func appendConjuncts(terms []string, expr constraint.Expr) []string {
	if and, ok := expr.(*constraint.AndExpr); ok {
		return appendConjuncts(appendConjuncts(terms, and.X), and.Y)
	}
	return append(terms, expr.String())
}
