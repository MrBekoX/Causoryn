package analyze

import "testing"

func gateRun(files ...SourceFile) Result { return Analyze(files, 0) }

func callRes(t *testing.T, r Result, from, to string) string {
	t.Helper()
	var got []string
	for _, e := range r.Edges {
		if e.Kind == EdgeCalls && e.From.QualifiedName == from && e.To.QualifiedName == to {
			got = append(got, e.Resolution)
		}
	}
	if len(got) != 1 {
		t.Fatalf("CALLS %s -> %s: want one edge, got %v", from, to, got)
	}
	return got[0]
}

func TestGatedCallKeepsResolutionWhenTheCalleeGateIsAmongTheCallers(t *testing.T) {
	r := gateRun(
		file("m.go", "package m\n\nfunc Main() { fromUngated() }\n\nfunc fromUngated() {}\n"),
		file("a_linux.go", "package m\n\nfunc sameFile() { sibling(); plain() }\n\nfunc sibling() {}\n"),
		file("p.go", "package m\n\nfunc plain() {}\n"),
		file("b_linux_amd64.go", "package m\n\nfunc narrower() { sibling() }\n\nfunc wider() {}\n"),
		file("c_linux.go", "package m\n\nfunc useWider() { wider() }\n"),
		file("m2.go", "package m\n\nfunc Ungated() { sibling() }\n"),
	)
	if got := callRes(t, r, "m.sameFile", "m.sibling"); got != ResolutionVerified {
		t.Errorf("gated caller to a callee with the same gate: %s", got)
	}
	if got := callRes(t, r, "m.sameFile", "m.plain"); got != ResolutionVerified {
		t.Errorf("gated caller to an ungated callee: %s", got)
	}
	if got := callRes(t, r, "m.narrower", "m.sibling"); got != ResolutionVerified {
		t.Errorf("caller with more terms than the callee: %s", got)
	}
	if got := callRes(t, r, "m.useWider", "m.wider"); got != ResolutionHeuristic {
		t.Errorf("callee with more terms than the caller: %s", got)
	}
	if got := callRes(t, r, "m.Ungated", "m.sibling"); got != ResolutionHeuristic {
		t.Errorf("ungated caller to a callee that exists only on linux: %s", got)
	}
}

func TestExclusiveSuffixCandidatesAreNotCompetitors(t *testing.T) {
	files := []SourceFile{
		file("f_linux.go", "package m\n\nfunc f() {}\n"),
		file("f_windows.go", "package m\n\nfunc f() {}\n"),
		file("c_linux.go", "package m\n\nfunc c() { f() }\n"),
		file("u.go", "package m\n\nfunc u() { f() }\n"),
		file("d_android.go", "package m\n\nfunc d() { g() }\n"),
		file("g_linux.go", "package m\n\nfunc g() {}\n"),
		file("g_android.go", "package m\n\nfunc g() {}\n"),
	}
	r := gateRun(files...)
	for _, e := range r.Edges {
		if e.Kind != EdgeCalls {
			continue
		}
		switch {
		case e.From.QualifiedName == "m.c" && e.To.RelativePath == "f_linux.go" && e.Resolution != ResolutionVerified:
			t.Errorf("c_linux.go to f_linux.go: %s", e.Resolution)
		case e.From.QualifiedName == "m.c" && e.To.RelativePath == "f_windows.go":
			t.Errorf("c_linux.go must not reach f_windows.go: %v", e)
		case e.From.QualifiedName == "m.u" && e.Resolution == ResolutionVerified:
			t.Errorf("an ungated caller of two competing declarations is verified: %v", e)
		case e.From.QualifiedName == "m.d" && e.Resolution == ResolutionVerified:
			t.Errorf("android and linux names build together: %v", e)
		}
	}
}

func TestReleaseTagNarrowing(t *testing.T) {
	build := func(goLine string) Result {
		return AnalyzeWithModules([]SourceFile{
			file("m.go", "package m\n\nfunc Main() { f(); h() }\n"),
			file("f.go", "//go:build go1.21\n\npackage m\n\nfunc f() { g() }\n"),
			file("g.go", "package m\n\nfunc g() {}\n"),
			file("h.go", "//go:build go1.24\n\npackage m\n\nfunc h() {}\n"),
		}, []ModuleFile{{RelativePath: "go.mod", Content: "module example.com/m\n\ngo " + goLine + "\n"}}, 0)
	}
	r := build("1.22")
	if got := callRes(t, r, "m.Main", "m.f"); got != ResolutionVerified {
		t.Errorf("go1.21 under a go 1.22 line is always true: %s", got)
	}
	if got := callRes(t, r, "m.f", "m.g"); got != ResolutionVerified {
		t.Errorf("caller behind an always-true tag: %s", got)
	}
	if got := callRes(t, r, "m.Main", "m.h"); got != ResolutionHeuristic {
		t.Errorf("go1.24 above the go line stays a gate: %s", got)
	}
	if got := callRes(t, build("1.20"), "m.Main", "m.f"); got != ResolutionHeuristic {
		t.Errorf("a go line below 1.21 does not narrow: %s", got)
	}
}

func TestGatedImportsAndEmbeddingFollowTheSubsetRule(t *testing.T) {
	r := AnalyzeWithModules([]SourceFile{
		file("a_linux.go", "package main\n\nimport \"example.com/m/p\"\n\ntype A struct{ base }\n\nfunc a() { _ = p.V() }\n\nfunc main() {}\n"),
		file("base.go", "package main\n\ntype base struct{}\n"),
		file("p/p.go", "package p\n\nfunc V() int { return 1 }\n"),
		file("p/p_linux.go", "package p\n\nfunc L() int { return 2 }\n"),
		file("p/p_darwin.go", "package p\n\nfunc D() int { return 3 }\n"),
		file("b.go", "package main\n\ntype B struct{ conn }\n"),
		file("conn_linux.go", "package main\n\ntype conn struct{}\n"),
	}, []ModuleFile{{RelativePath: "go.mod", Content: "module example.com/m\n\ngo 1.26\n"}}, 0)
	want := map[string]string{"p/p.go": ResolutionVerified, "p/p_linux.go": ResolutionVerified, "p/p_darwin.go": ResolutionHeuristic}
	for _, e := range r.Edges {
		if e.Kind == EdgeImports && e.From.RelativePath == "a_linux.go" {
			if w, ok := want[e.To.RelativePath]; !ok || w != e.Resolution {
				t.Errorf("IMPORTS a_linux.go -> %s: %s, want %s", e.To.RelativePath, e.Resolution, w)
			}
			delete(want, e.To.RelativePath)
		}
		if e.Kind == EdgeInherits && e.From.QualifiedName == "main.A" && e.Resolution != ResolutionVerified {
			t.Errorf("gated type embeds an ungated type: %s", e.Resolution)
		}
		if e.Kind == EdgeInherits && e.From.QualifiedName == "main.B" && e.Resolution != ResolutionHeuristic {
			t.Errorf("ungated type embeds a gated-only type: %s", e.Resolution)
		}
	}
	if len(want) != 0 {
		t.Errorf("missing IMPORTS edges: %v", want)
	}
}
