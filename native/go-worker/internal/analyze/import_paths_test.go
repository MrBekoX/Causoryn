package analyze

import (
	"go/ast"
	"testing"
)

// astFileStub marks a fileCtx as parsed (newImportIndex skips unparsed files).
var astFileStub = ast.File{}

// Non-canonical import paths are never resolved through go.mod: Go itself
// rejects them, and a "verified" edge to a directory the compiler would not
// pick is a false proof.
func TestNonCanonicalImportPathsAreUnresolved(t *testing.T) {
	res := AnalyzeWithModules([]SourceFile{
		file("main.go", `package main

import (
	_ "example.com/m/a/../b"
	_ "example.com/m/a//b"
	_ "example.com/m/a/./b"
	_ "example.com/m/b/"
	_ "example.com/m/../m/b"
)

func main() {}
`),
		file("b/b.go", "package b\n"),
	}, []ModuleFile{goMod("go.mod", "example.com/m")}, 0)
	for _, p := range []string{
		"example.com/m/a/../b", "example.com/m/a//b", "example.com/m/a/./b",
		"example.com/m/b/", "example.com/m/../m/b",
	} {
		e := importEdge(res.Edges, fileRef("main.go"), externalRef(p))
		if e == nil || e.Resolution != ResolutionUnresolved {
			t.Fatalf("%q: expected unresolved UnknownExternal, got %v", p, e)
		}
	}
	for _, e := range edgesOfKind(res.Edges, EdgeImports) {
		if e.To.Kind == "File" {
			t.Fatalf("a non-canonical path must not link a file: %v", summarize([]Edge{e}))
		}
	}
}

func TestResolveImportDirByGoModRejectsNonCanonicalPaths(t *testing.T) {
	roots := parseModuleFiles([]ModuleFile{goMod("go.mod", "example.com/m")})
	for _, p := range []string{"example.com/m/a/../b", "example.com/m//b", "example.com/m/./b", "example.com/m/b/", "example.com/m/.."} {
		if dir, ok := resolveImportDirByGoMod(roots, p); ok {
			t.Fatalf("%q must not resolve through go.mod, got %q", p, dir)
		}
	}
	if dir, ok := resolveImportDirByGoMod(roots, "example.com/m/b/c"); !ok || dir != "b/c" {
		t.Fatalf("canonical path must resolve, got %q %v", dir, ok)
	}
}

// A directory that belongs to a nested module (it has its own go.mod) is not
// part of the outer module: the outer module path does not reach into it.
func TestNestedModuleDirectoryIsNotResolvedThroughTheOuterModule(t *testing.T) {
	res := AnalyzeWithModules([]SourceFile{
		file("main.go", "package main\n\nimport (\n\t\"example.com/m/sub/x\"\n\t\"example.com/other/x\"\n\t\"example.com/m/plain\"\n)\n\nfunc main() {}\n"),
		file("sub/x/x.go", "package x\n"),
		file("plain/p.go", "package plain\n"),
	}, []ModuleFile{goMod("go.mod", "example.com/m"), goMod("sub/go.mod", "example.com/other")}, 0)
	// Through the nested module's own path: verified.
	if e := importEdge(res.Edges, fileRef("main.go"), fileRef("sub/x/x.go")); e == nil || e.Resolution != ResolutionVerified {
		t.Fatalf("nested module path must resolve to its directory, got %v", e)
	}
	// Through the outer module path: the directory is not the outer module's.
	if e := importEdge(res.Edges, fileRef("main.go"), externalRef("example.com/m/sub/x")); e == nil || e.Resolution != ResolutionHeuristic {
		t.Fatalf("outer module path into a nested module must not be verified, got %v", e)
	}
	if e := importEdge(res.Edges, fileRef("main.go"), fileRef("plain/p.go")); e == nil || e.Resolution != ResolutionVerified {
		t.Fatalf("an ordinary outer module directory stays verified, got %v", e)
	}
}

func TestSuffixDirUsesTheImportPathsOwnSuffixes(t *testing.T) {
	idx := newImportIndex([]*fileCtx{
		{relativePath: "pkg/orders/o.go", dir: "pkg/orders", pkgName: "orders", f: &astFileStub},
		{relativePath: "orders/o.go", dir: "orders", pkgName: "orders", f: &astFileStub},
	})
	if dir, ok := idx.suffixDir("example.com/shop/pkg/orders"); !ok || dir != "pkg/orders" {
		t.Fatalf("the longest matching directory wins, got %q %v", dir, ok)
	}
	if dir, ok := idx.suffixDir("example.com/shop/orders"); !ok || dir != "orders" {
		t.Fatalf("got %q %v", dir, ok)
	}
	if _, ok := idx.suffixDir("example.com/shop/ordersx"); ok {
		t.Fatalf("a suffix must start at a path element boundary")
	}
}
