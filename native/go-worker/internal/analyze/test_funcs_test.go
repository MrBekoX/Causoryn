package analyze

import "testing"

const calcSrc = `package calc

func Add(a, b int) int { return a + b }

type Box struct{}

func (b *Box) Open() {}
`

func TestValidGoTestFunctionsBecomeTestNodes(t *testing.T) {
	res := Analyze([]SourceFile{
		file("calc/calc.go", calcSrc),
		file("calc/calc_test.go", `package calc

import "testing"

func TestAdd(t *testing.T) {
	if Add(1, 2) != 3 {
		t.Fatal("bad")
	}
}

func Test(t *testing.T) {}

func Test_snake(t *testing.T) {}

func TestÄcute(t *testing.T) {}

func FuzzAdd(f *testing.F) { Add(1, 1) }
`),
	}, 0)

	for _, name := range []string{"calc.TestAdd", "calc.Test", "calc.Test_snake", "calc.TestÄcute", "calc.FuzzAdd"} {
		n := findNodeAt(res.Nodes, "Test", name, "calc/calc_test.go")
		if n == nil {
			t.Fatalf("expected Test node %s", name)
		}
		if n.Span == nil || n.Span.StartLine <= 0 {
			t.Fatalf("Test node %s must carry a declaration span", name)
		}
		if findNodeAt(res.Nodes, "Function", name, "calc/calc_test.go") != nil {
			t.Fatalf("%s must not also be a Function node", name)
		}
		contains := findEdgeFull(res.Edges, EdgeContains,
			NodeRef{Kind: "File", QualifiedName: "calc/calc_test.go", RelativePath: "calc/calc_test.go"},
			NodeRef{Kind: "Test", QualifiedName: name, RelativePath: "calc/calc_test.go"})
		if contains == nil || contains.Resolution != ResolutionVerified {
			t.Fatalf("expected verified File CONTAINS Test for %s", name)
		}
	}
	// CALLS originates from the Test node and TESTS mirrors the verified call.
	calls := findEdgeFull(res.Edges, EdgeCalls,
		NodeRef{Kind: "Test", QualifiedName: "calc.TestAdd", RelativePath: "calc/calc_test.go"},
		NodeRef{Kind: "Function", QualifiedName: "calc.Add", RelativePath: "calc/calc.go"})
	if calls == nil || calls.Resolution != ResolutionVerified {
		t.Fatalf("expected verified CALLS Test -> Function, got %v", calls)
	}
	tests := findEdgeFull(res.Edges, EdgeTests,
		NodeRef{Kind: "Test", QualifiedName: "calc.TestAdd", RelativePath: "calc/calc_test.go"},
		NodeRef{Kind: "Function", QualifiedName: "calc.Add", RelativePath: "calc/calc.go"})
	if tests == nil || tests.Resolution != ResolutionVerified {
		t.Fatalf("expected verified TESTS Test -> Function, got %v", tests)
	}
	if len(tests.Evidence) == 0 || tests.Evidence[0].Span == nil || tests.Evidence[0].Span.RelativePath != "calc/calc_test.go" {
		t.Fatalf("TESTS must carry an ast-span evidence of the call site in the test file")
	}
	if findEdgeFull(res.Edges, EdgeTests,
		NodeRef{Kind: "Test", QualifiedName: "calc.FuzzAdd", RelativePath: "calc/calc_test.go"},
		NodeRef{Kind: "Function", QualifiedName: "calc.Add", RelativePath: "calc/calc.go"}) == nil {
		t.Fatalf("expected TESTS from the fuzz target")
	}
}

func TestInvalidTestSignaturesStayFunctions(t *testing.T) {
	res := Analyze([]SourceFile{
		file("calc/calc_test.go", `package calc

import (
	"testing"
	other "example.com/other"
)

func Testfoo(t *testing.T)                {}
func TestTwoParams(t *testing.T, n int)   {}
func TestNoParams()                       {}
func TestValue(t testing.T)               {}
func TestWrongPkg(t *other.T)             {}
func TestResult(t *testing.T) error       { return nil }
func TestG[X any](t *testing.T)           {}
func TestMain(m *testing.M)               {}
func BenchmarkAdd(b *testing.B)           {}
func ExampleAdd()                         {}
func Testé(t *testing.T)                  {}
func FuzzWrong(t *testing.T)              {}
func TestMulti(a, b *testing.T)           {}

type S struct{}

func (s S) TestMethod(t *testing.T) {}
`),
	}, 0)
	if got := countNodes(res.Nodes, "Test"); got != 0 {
		t.Fatalf("expected no Test nodes, got %d", got)
	}
	for _, name := range []string{"calc.Testfoo", "calc.TestTwoParams", "calc.TestNoParams", "calc.TestValue",
		"calc.TestWrongPkg", "calc.TestResult", "calc.TestG", "calc.TestMain", "calc.BenchmarkAdd",
		"calc.ExampleAdd", "calc.Testé", "calc.FuzzWrong", "calc.TestMulti"} {
		if findNodeAt(res.Nodes, "Function", name, "calc/calc_test.go") == nil {
			t.Fatalf("expected %s to remain a Function node", name)
		}
	}
	if findNodeAt(res.Nodes, "Method", "calc.S.TestMethod", "calc/calc_test.go") == nil {
		t.Fatalf("expected the receiver method to remain a Method node")
	}
	if len(edgesOfKind(res.Edges, EdgeTests)) != 0 {
		t.Fatalf("no TESTS edge without a Test node")
	}
}

func TestTestNameOutsideTestFilesIsNotATest(t *testing.T) {
	res := Analyze([]SourceFile{
		file("calc/helper.go", "package calc\n\nimport \"testing\"\n\nfunc TestHelper(t *testing.T) {}\n"),
		file("calc/_ignored_test.go", "package calc\n\nimport \"testing\"\n\nfunc TestIgnored(t *testing.T) {}\n"),
		file("calc/.hidden_test.go", "package calc\n\nimport \"testing\"\n\nfunc TestHidden(t *testing.T) {}\n"),
	}, 0)
	if got := countNodes(res.Nodes, "Test"); got != 0 {
		t.Fatalf("expected no Test nodes (non-test or ignored file names), got %d", got)
	}
}

func TestTestingImportAliasAndDotImport(t *testing.T) {
	res := Analyze([]SourceFile{
		file("a/a_test.go", "package a\n\nimport tt \"testing\"\n\nfunc TestAliased(t *tt.T) {}\n"),
		file("b/b_test.go", "package b\n\nimport . \"testing\"\n\nfunc TestDot(t *T) {}\nfunc FuzzDot(f *F) {}\n"),
		file("c/c_test.go", "package c\n\nfunc TestNoImport(t *testing.T) {}\n"),
		file("d/d_test.go", "package d\n\nimport tt \"testing\"\n\nfunc TestStaleName(t *testing.T) {}\n"),
	}, 0)
	for _, want := range []struct{ path, name string }{{"a/a_test.go", "a.TestAliased"}, {"b/b_test.go", "b.TestDot"}, {"b/b_test.go", "b.FuzzDot"}} {
		if findNodeAt(res.Nodes, "Test", want.name, want.path) == nil {
			t.Fatalf("expected Test node %s", want.name)
		}
	}
	for _, name := range []string{"c.TestNoImport", "d.TestStaleName"} {
		for _, n := range res.Nodes {
			if n.Kind == "Test" && n.QualifiedName == name {
				t.Fatalf("%s must not be a Test node (testing is not bound to the parameter type)", name)
			}
		}
	}
}

func TestTestsEdgesKeepCallResolutionHonesty(t *testing.T) {
	res := Analyze([]SourceFile{
		file("calc/calc.go", calcSrc),
		file("calc/calc_test.go", `package calc

import (
	"encoding/json"
	"testing"
)

func helper(t *testing.T) {}

func TestHonesty(t *testing.T) {
	var b *Box
	b.Open()
	json.Marshal(nil)
	t.Fatal("x")
	helper(nil)
}

func TestCallsTest(t *testing.T) { TestHonesty(t) }
`),
		file("calc/prod.go", "package calc\n\nfunc Prod() { Add(1, 2) }\n"),
	}, 0)
	// Unique method name -> heuristic CALLS and heuristic TESTS to the Method.
	mustEdge(t, res.Edges, EdgeCalls, "calc.TestHonesty", "calc.Box.Open", ResolutionHeuristic)
	mustEdge(t, res.Edges, EdgeTests, "calc.TestHonesty", "calc.Box.Open", ResolutionHeuristic)
	// Same-package helper -> verified.
	mustEdge(t, res.Edges, EdgeTests, "calc.TestHonesty", "calc.helper", ResolutionVerified)
	// External / unresolved targets never get TESTS.
	for _, e := range edgesOfKind(res.Edges, EdgeTests) {
		if e.To.Kind == "UnknownExternal" {
			t.Fatalf("TESTS must not target UnknownExternal: %v", summarize([]Edge{e}))
		}
	}
	// Test -> Test is a CALLS edge but not a TESTS edge.
	mustEdge(t, res.Edges, EdgeCalls, "calc.TestCallsTest", "calc.TestHonesty", ResolutionVerified)
	if findEdgeOfKind(res.Edges, EdgeTests, "calc.TestCallsTest", "calc.TestHonesty") != nil {
		t.Fatalf("no TESTS edge between two Test nodes")
	}
	// A production function calling code never produces TESTS.
	if findEdgeOfKind(res.Edges, EdgeTests, "calc.Prod", "calc.Add") != nil {
		t.Fatalf("TESTS only originates from Test nodes")
	}
}

func TestExternalTestPackageResolvesThroughGoMod(t *testing.T) {
	res := AnalyzeWithModules([]SourceFile{
		file("calc/calc.go", calcSrc),
		file("calc/calc_ext_test.go", `package calc_test

import (
	"testing"

	"example.com/m/calc"
)

func TestExternal(t *testing.T) { calc.Add(1, 2) }
`),
	}, []ModuleFile{goMod("go.mod", "example.com/m")}, 0)
	mustEdge(t, res.Edges, EdgeTests, "calc_test.TestExternal", "calc.Add", ResolutionVerified)
}

func TestTestGraphIsDeterministic(t *testing.T) {
	files := func() []SourceFile {
		return []SourceFile{
			file("calc/calc.go", calcSrc),
			file("calc/calc_test.go", "package calc\n\nimport \"testing\"\n\nfunc TestA(t *testing.T) { Add(1, 1) }\nfunc TestB(t *testing.T) { Add(2, 2) }\n"),
		}
	}
	first := Analyze(files(), 0)
	second := Analyze(files(), 0)
	if len(first.Edges) != len(second.Edges) || len(first.Nodes) != len(second.Nodes) {
		t.Fatalf("results differ between runs")
	}
	for i := range first.Edges {
		if edgeSortKey(first.Edges[i]) != edgeSortKey(second.Edges[i]) {
			t.Fatalf("edge order differs at %d", i)
		}
	}
}
