package analyze

import "testing"

func typeRef(kind, qname, path string) NodeRef {
	return NodeRef{Kind: kind, QualifiedName: qname, RelativePath: path}
}

func TestStructEmbeddingSamePackageIsVerifiedInherits(t *testing.T) {
	res := Analyze([]SourceFile{
		file("shapes/base.go", "package shapes\n\ntype Base struct{}\n\ntype Namer interface{ Name() string }\n\ntype Alias = Base\n"),
		file("shapes/circle.go", "package shapes\n\ntype Circle struct {\n\tBase\n\t*Namer\n\tAlias\n\tradius float64\n}\n"),
	}, 0)
	for _, target := range []NodeRef{
		typeRef("Class", "shapes.Base", "shapes/base.go"),
		typeRef("Interface", "shapes.Namer", "shapes/base.go"),
		typeRef("Type", "shapes.Alias", "shapes/base.go"),
	} {
		e := findEdgeFull(res.Edges, EdgeInherits, typeRef("Class", "shapes.Circle", "shapes/circle.go"), target)
		if e == nil || e.Resolution != ResolutionVerified {
			t.Fatalf("expected verified INHERITS Circle -> %s, got %v", target.QualifiedName, e)
		}
		if len(e.Evidence) == 0 || e.Evidence[0].Span == nil || e.Evidence[0].Span.RelativePath != "shapes/circle.go" {
			t.Fatalf("evidence must be the embedded field span in the owner file")
		}
	}
	if len(edgesOfKind(res.Edges, EdgeInherits)) != 3 {
		t.Fatalf("named fields must not produce INHERITS: %v", summarize(edgesOfKind(res.Edges, EdgeInherits)))
	}
}

func TestInterfaceEmbeddingAndNoImplements(t *testing.T) {
	res := Analyze([]SourceFile{
		file("io2/io2.go", `package io2

type Reader interface{ Read() }
type Writer interface{ Write() }
type Number interface{ ~int | ~int64 }
type RW interface {
	Reader
	Writer
	error
	Close()
	Number
}
type Impl struct{}

func (Impl) Read()  {}
func (Impl) Write() {}
`),
	}, 0)
	owner := typeRef("Interface", "io2.RW", "io2/io2.go")
	for _, n := range []string{"Reader", "Writer"} {
		e := findEdgeFull(res.Edges, EdgeInherits, owner, typeRef("Interface", "io2."+n, "io2/io2.go"))
		if e == nil || e.Resolution != ResolutionVerified {
			t.Fatalf("expected verified INHERITS RW -> %s", n)
		}
	}
	// `error` is predeclared: heuristic external, never verified.
	if e := findEdgeFull(res.Edges, EdgeInherits, owner, externalRef("error")); e == nil || e.Resolution != ResolutionHeuristic || e.Ambiguity == nil {
		t.Fatalf("predeclared error: expected heuristic UnknownExternal, got %v", e)
	}
	// Number embeds a union constraint, which is not inheritance; RW embeds Number by name.
	if e := findEdgeFull(res.Edges, EdgeInherits, owner, typeRef("Interface", "io2.Number", "io2/io2.go")); e == nil {
		t.Fatalf("a named embedded interface (even a constraint) is an embedding")
	}
	if len(edgesOfKind(res.Edges, EdgeInherits)) != 4 {
		t.Fatalf("union elements must be skipped: %v", summarize(edgesOfKind(res.Edges, EdgeInherits)))
	}
	if len(edgesOfKind(res.Edges, "IMPLEMENTS")) != 0 {
		t.Fatalf("interface satisfaction needs go/types: no IMPLEMENTS edges")
	}
}

func TestEmbeddingAcrossPackagesThroughGoMod(t *testing.T) {
	res := AnalyzeWithModules([]SourceFile{
		file("models/base.go", "package models\n\ntype Base struct{}\n"),
		file("models/dup.go", "package models\n\ntype Generic[T any] struct{}\n"),
		file("svc/svc.go", `package svc

import (
	"sync"

	m "example.com/m/models"
	"example.com/m/missing"
	"example.com/m/models"
)

type Service struct {
	m.Base
	*models.Generic[int]
	sync.Mutex
	missing.Thing
	m.Nope
	Unknown
}
`),
	}, modOnly, 0)
	owner := typeRef("Class", "svc.Service", "svc/svc.go")
	if e := findEdgeFull(res.Edges, EdgeInherits, owner, typeRef("Class", "models.Base", "models/base.go")); e == nil || e.Resolution != ResolutionVerified {
		t.Fatalf("cross-package embedding via go.mod: expected verified, got %v", e)
	}
	if e := findEdgeFull(res.Edges, EdgeInherits, owner, typeRef("Class", "models.Generic", "models/dup.go")); e == nil || e.Resolution != ResolutionVerified {
		t.Fatalf("generic embedded type: expected verified, got %v", e)
	}
	for _, ext := range []string{"sync.Mutex", "missing.Thing"} {
		if e := findEdgeFull(res.Edges, EdgeInherits, owner, externalRef(ext)); e == nil || e.Resolution != ResolutionHeuristic {
			t.Fatalf("%s: expected heuristic external, got %v", ext, e)
		}
	}
	for _, ext := range []string{"m.Nope", "Unknown"} {
		if e := findEdgeFull(res.Edges, EdgeInherits, owner, externalRef(ext)); e == nil || e.Resolution != ResolutionUnresolved {
			t.Fatalf("%s: expected unresolved, got %v", ext, e)
		}
	}
	for _, w := range res.Warnings {
		t.Fatalf("unresolved embedding must not add warnings, got %q", w)
	}
}

func TestEmbeddingWithoutGoModIsNeverVerifiedAcrossPackages(t *testing.T) {
	res := Analyze([]SourceFile{
		file("models/base.go", "package models\n\ntype Base struct{}\n"),
		file("svc/svc.go", "package svc\n\nimport \"example.com/x/models\"\n\ntype Service struct{ models.Base }\n"),
	}, 0)
	e := findEdgeFull(res.Edges, EdgeInherits, typeRef("Class", "svc.Service", "svc/svc.go"), typeRef("Class", "models.Base", "models/base.go"))
	if e == nil || e.Resolution != ResolutionHeuristic || e.Ambiguity == nil {
		t.Fatalf("without go.mod: expected heuristic with ambiguity, got %v", e)
	}
}

func TestEmbeddingSelfAndDirectoriesDoNotCollide(t *testing.T) {
	res := Analyze([]SourceFile{
		file("a/a.go", "package util\n\ntype Base struct{}\n"),
		file("b/b.go", "package util\n\ntype Wrap struct{ Base }\n"),
	}, 0)
	// b has no Base: the same package name in another directory must not match.
	if e := findEdgeOfKind(res.Edges, EdgeInherits, "util.Wrap", "util.Base"); e != nil {
		t.Fatalf("same package name in another directory must not resolve: %v", summarize([]Edge{*e}))
	}
	if e := findEdgeFull(res.Edges, EdgeInherits, typeRef("Class", "util.Wrap", "b/b.go"), externalRef("Base")); e == nil || e.Resolution != ResolutionUnresolved {
		t.Fatalf("expected unresolved UnknownExternal(Base), got %v", e)
	}
}
