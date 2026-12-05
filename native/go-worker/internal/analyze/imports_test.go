package analyze

import (
	"fmt"
	"strings"
	"testing"
)

func fileRef(path string) NodeRef {
	return NodeRef{Kind: "File", QualifiedName: path, RelativePath: path}
}

func externalRef(name string) NodeRef {
	return NodeRef{Kind: "UnknownExternal", QualifiedName: name}
}

func importEdge(edges []Edge, from, to NodeRef) *Edge {
	return findEdgeFull(edges, EdgeImports, from, to)
}

var modOnly = []ModuleFile{goMod("go.mod", "example.com/m")}

func TestImportsInModulePackageAreVerifiedFileEdges(t *testing.T) {
	res := AnalyzeWithModules([]SourceFile{
		file("cmd/app/main.go", "package main\n\nimport (\n\t\"example.com/m/pkg/store\"\n)\n\nfunc main() { store.Open() }\n"),
		file("pkg/store/b.go", "package store\n\nfunc Close() {}\n"),
		file("pkg/store/a.go", "package store\n\nfunc Open() {}\n"),
		file("pkg/store/a_test.go", "package store\n\nimport \"testing\"\n\nfunc TestA(t *testing.T) {}\n"),
		file("pkg/store/z_ext_test.go", "package store_test\n"),
	}, modOnly, 0)
	imports := edgesOfKind(res.Edges, EdgeImports)
	var fromMain []Edge
	for _, e := range imports {
		if e.From.QualifiedName == "cmd/app/main.go" {
			fromMain = append(fromMain, e)
		}
	}
	// Exactly the two non-test files of the package, in sorted order (the global edge sort).
	if len(fromMain) != 2 {
		t.Fatalf("expected 2 IMPORTS edges from main.go, got %v", summarize(fromMain))
	}
	if fromMain[0].To != fileRef("pkg/store/a.go") || fromMain[1].To != fileRef("pkg/store/b.go") {
		t.Fatalf("unexpected targets: %v", summarize(fromMain))
	}
	for _, e := range fromMain {
		if e.Resolution != ResolutionVerified {
			t.Fatalf("expected verified, got %s", e.Resolution)
		}
		if len(e.Evidence) == 0 || e.Evidence[0].Span == nil || e.Evidence[0].Span.StartLine != 4 || e.Evidence[0].Span.RelativePath != "cmd/app/main.go" {
			t.Fatalf("evidence must be the import spec span, got %+v", e.Evidence)
		}
	}
	// The importing file of a _test.go file also gets edges.
	if importEdge(res.Edges, fileRef("pkg/store/a_test.go"), externalRef("testing")) == nil {
		t.Fatalf("expected IMPORTS from the test file to the testing package")
	}
}

func TestImportsStdlibAndThirdPartyAreHeuristicExternal(t *testing.T) {
	res := AnalyzeWithModules([]SourceFile{
		file("main.go", "package main\n\nimport (\n\t\"fmt\"\n\t_ \"net/http/pprof\"\n\t. \"strings\"\n\tx \"github.com/acme/lib/v2\"\n\t\"C\"\n)\n\nfunc main() {}\n"),
	}, modOnly, 0)
	for _, p := range []string{"fmt", "net/http/pprof", "strings", "github.com/acme/lib/v2"} {
		e := importEdge(res.Edges, fileRef("main.go"), externalRef(p))
		if e == nil {
			t.Fatalf("expected IMPORTS edge to %q", p)
		}
		if e.Resolution != ResolutionHeuristic || e.Ambiguity == nil {
			t.Fatalf("%q: expected heuristic with ambiguity, got %s / %v", p, e.Resolution, e.Ambiguity)
		}
	}
	if !strings.Contains(importEdge(res.Edges, fileRef("main.go"), externalRef("fmt")).Ambiguity.Reason, "standard library") {
		t.Fatalf("stdlib rule must be named in the reason")
	}
	if !strings.Contains(importEdge(res.Edges, fileRef("main.go"), externalRef("github.com/acme/lib/v2")).Ambiguity.Reason, "outside the analysis set") {
		t.Fatalf("third-party reason must say outside the analysis set")
	}
	if findNodeAt(res.Nodes, "UnknownExternal", "C", "") != nil {
		t.Fatalf(`import "C" is a cgo pseudo-package and must not be emitted`)
	}
}

func TestImportsModuleDirectoryEdgeCases(t *testing.T) {
	res := AnalyzeWithModules([]SourceFile{
		file("main.go", "package main\n\nimport (\n\t\"example.com/m/onlymain\"\n\t\"example.com/m/onlytests\"\n\t\"example.com/m/multi\"\n\t\"example.com/m/missing\"\n\t\"example.com/m\"\n\t\"./rel\"\n)\n\nfunc main() {}\n"),
		file("onlymain/m.go", "package main\n"),
		file("onlytests/x_test.go", "package onlytests\n"),
		file("multi/a.go", "package multi\n"),
		file("multi/gen.go", "package gen\n"),
		file("root.go", "package m\n"),
	}, modOnly, 0)
	if e := importEdge(res.Edges, fileRef("main.go"), externalRef("example.com/m/onlymain")); e == nil || e.Resolution != ResolutionUnresolved {
		t.Fatalf("package main directory is not importable: expected unresolved, got %v", e)
	}
	if e := importEdge(res.Edges, fileRef("main.go"), externalRef("example.com/m/onlytests")); e == nil || e.Resolution != ResolutionUnresolved {
		t.Fatalf("test-only directory is not importable: expected unresolved, got %v", e)
	}
	for _, target := range []string{"multi/a.go", "multi/gen.go"} {
		if e := importEdge(res.Edges, fileRef("main.go"), fileRef(target)); e == nil || e.Resolution != ResolutionHeuristic || e.Ambiguity == nil {
			t.Fatalf("multiple package names in one directory: expected heuristic with ambiguity for %s, got %v", target, e)
		}
	}
	if e := importEdge(res.Edges, fileRef("main.go"), externalRef("example.com/m/missing")); e == nil || e.Resolution != ResolutionHeuristic {
		t.Fatalf("in-module directory outside the analysis set: expected heuristic external, got %v", e)
	}
	if e := importEdge(res.Edges, fileRef("main.go"), fileRef("root.go")); e == nil || e.Resolution != ResolutionVerified {
		t.Fatalf("module root import must map to the root directory package, got %v", e)
	}
	if e := importEdge(res.Edges, fileRef("main.go"), externalRef("./rel")); e == nil || e.Resolution != ResolutionUnresolved {
		t.Fatalf("relative import path: expected unresolved, got %v", e)
	}
}

func TestImportsWithoutGoModNeverVerified(t *testing.T) {
	res := Analyze([]SourceFile{
		file("cmd/app/main.go", "package main\n\nimport \"example.com/shop/pkg/orders\"\nimport \"fmt\"\n\nfunc main() {}\n"),
		file("pkg/orders/o.go", "package orders\n"),
	}, 0)
	e := importEdge(res.Edges, fileRef("cmd/app/main.go"), fileRef("pkg/orders/o.go"))
	if e == nil || e.Resolution != ResolutionHeuristic || e.Ambiguity == nil {
		t.Fatalf("directory-suffix match without go.mod: expected heuristic with ambiguity, got %v", e)
	}
	if !strings.Contains(e.Ambiguity.Reason, "directory suffix") {
		t.Fatalf("reason must name the suffix rule: %s", e.Ambiguity.Reason)
	}
	if f := importEdge(res.Edges, fileRef("cmd/app/main.go"), externalRef("fmt")); f == nil || f.Resolution != ResolutionHeuristic {
		t.Fatalf("stdlib import without go.mod: expected heuristic external, got %v", f)
	}
}

func TestImportsTargetCapStatesOmittedCountWithoutWarning(t *testing.T) {
	files := []SourceFile{file("main.go", "package main\n\nimport \"example.com/m/big\"\n\nfunc main() {}\n")}
	for i := 0; i < MaxImportTargetFiles+5; i++ {
		files = append(files, file(fmt.Sprintf("big/f%03d.go", i), "package big\n"))
	}
	res := AnalyzeWithModules(files, modOnly, 0)
	n := 0
	for _, e := range edgesOfKind(res.Edges, EdgeImports) {
		if e.From.QualifiedName == "main.go" {
			n++
		}
	}
	if n != MaxImportTargetFiles {
		t.Fatalf("expected the import to link exactly %d files, got %d", MaxImportTargetFiles, n)
	}
	if importEdge(res.Edges, fileRef("main.go"), fileRef("big/f000.go")) == nil || importEdge(res.Edges, fileRef("main.go"), fileRef(fmt.Sprintf("big/f%03d.go", MaxImportTargetFiles))) != nil {
		t.Fatalf("the first sorted files must be kept and the rest dropped")
	}
	e := importEdge(res.Edges, fileRef("main.go"), fileRef("big/f000.go"))
	if !strings.Contains(e.Evidence[0].Rationale, "5 omitted") {
		t.Fatalf("the edge must state the omitted count, got %q", e.Evidence[0].Rationale)
	}
	// The cut is told on the edge, not as a result-wide warning: the result stays ready.
	if len(res.Warnings) != 0 || res.State != "ready" {
		t.Fatalf("a capped import must keep the result ready, got %s warnings=%v", res.State, res.Warnings)
	}
}

func TestImportsAreDeterministic(t *testing.T) {
	build := func() Result {
		return AnalyzeWithModules([]SourceFile{
			file("z.go", "package z\n\nimport (\n\t\"fmt\"\n\t\"example.com/m/a\"\n)\n"),
			file("a/a2.go", "package a\n"),
			file("a/a1.go", "package a\n"),
		}, modOnly, 0)
	}
	first, second := build(), build()
	if len(first.Edges) != len(second.Edges) {
		t.Fatalf("edge counts differ")
	}
	for i := range first.Edges {
		if edgeSortKey(first.Edges[i]) != edgeSortKey(second.Edges[i]) {
			t.Fatalf("order differs at %d", i)
		}
	}
}
