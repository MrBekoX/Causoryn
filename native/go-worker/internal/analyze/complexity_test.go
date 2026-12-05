package analyze

import (
	"reflect"
	"strings"
	"testing"
)

// WP9c cyclomatic complexity: attributes.cyclomatic = 1 + decision points of a
// declaration's own body (spec 2026-12-05-wp9c-complexity.md sections 1-4).

const goldenSource = `package m

func empty() {}

func ifElse(a int) int {
	if a > 0 {
		return 1
	} else if a < 0 {
		return 2
	} else {
		return 3
	}
}

func guard() error {
	if err := step(); err != nil {
		return err
	}
	return nil
}

func loops(xs []int) {
	for i := 0; i < 3; i++ {
	}
	for len(xs) > 0 {
		xs = xs[1:]
	}
	for {
		break
	}
	for range xs {
	}
	for _, x := range xs {
		_ = x
	}
}

func switches(x int, v any) {
	switch x {
	case 1:
	case 2, 3:
	default:
	}
	switch v.(type) {
	case int:
	case string, bool:
	default:
	}
	switch {
	case x > 0:
	}
}

func selects(c chan int, d chan int) {
	select {
	case <-c:
	case d <- 1:
	default:
	}
}

func logic(a, b, c bool) bool {
	return a && b || c
}

func notCounted() {
	defer step()
	go step()
	goto done
done:
	return
}

func literals(xs []int) {
	keep := func(x int) bool {
		if x > 0 && x < 9 {
			return true
		}
		return false
	}
	for range xs {
		keep(1)
	}
}

var handler = func() {
	if true {
	}
}

type S struct{}

func (s *S) Method(a bool) {
	if a {
	}
}

func (s S) Plain() {}

func external(x int) int

func (s S) externalMethod(x int) int

func init() {
	if flag {
	}
}

func init() {
	for {
		break
	}
}
`

const goldenTestSource = `package m

import "testing"

func TestTable(t *testing.T) {
	for _, tc := range cases {
		if tc.ok && tc.n > 0 {
			t.Log(tc)
		}
	}
}

func TestEmpty(t *testing.T) {}

func helperNotTest(t *testing.T, extra int) {
	if extra > 0 {
	}
}
`

func analyzeSources(files ...SourceFile) Result {
	return Analyze(files, 0)
}

func sourceFile(path, content string) SourceFile {
	return SourceFile{RelativePath: path, SourceHash: "hash-" + path, Content: content}
}

// cyclomaticOf returns the attribute of a node and whether it is present.
func cyclomaticOf(t *testing.T, res Result, kind, qname, relPath string) (int, bool) {
	t.Helper()
	node := findNodeAt(res.Nodes, kind, qname, relPath)
	if node == nil {
		t.Fatalf("node %s %s (%s) not found", kind, qname, relPath)
	}
	value, ok := node.Attributes["cyclomatic"]
	if !ok {
		return 0, false
	}
	n, isInt := value.(int)
	if !isInt {
		t.Fatalf("%s %s: cyclomatic must be an int, got %T", kind, qname, value)
	}
	return n, true
}

func wantCyclomatic(t *testing.T, res Result, kind, qname, relPath string, want int) {
	t.Helper()
	got, ok := cyclomaticOf(t, res, kind, qname, relPath)
	if !ok {
		t.Errorf("%s %s: no cyclomatic attribute, want %d", kind, qname, want)
		return
	}
	if got != want {
		t.Errorf("%s %s: cyclomatic = %d, want %d", kind, qname, got, want)
	}
}

func TestCyclomaticGoldenFunctionsAndMethods(t *testing.T) {
	res := analyzeSources(sourceFile("pkg/m/m.go", goldenSource))
	if len(res.Diagnostics) != 0 {
		t.Fatalf("unexpected diagnostics: %+v", res.Diagnostics)
	}
	const path = "pkg/m/m.go"
	for _, want := range []struct {
		kind, qname string
		value       int
	}{
		{"Function", "m.empty", 1},
		{"Function", "m.ifElse", 3},     // if, else if (plain else adds nothing)
		{"Function", "m.guard", 2},      // `if err != nil` is an ordinary if
		{"Function", "m.loops", 6},      // 3-clause, cond-only, infinite, range, range with vars
		{"Function", "m.switches", 6},   // 2 + 2 non-default cases, default adds nothing, tagless +1
		{"Function", "m.selects", 3},    // 2 non-default select cases
		{"Function", "m.logic", 3},      // && and ||
		{"Function", "m.notCounted", 1}, // defer, go, goto, label, return
		{"Function", "m.literals", 4},   // func literal is not a node: if + && + for
		{"Method", "m.S.Method", 2},     // method with a body
		{"Method", "m.S.Plain", 1},      // empty body still has the base 1
		{"Function", "m.init", 3},       // two init decls share one node: 1 + 1 + 1
	} {
		wantCyclomatic(t, res, want.kind, want.qname, path, want.value)
	}
}

func TestCyclomaticBodylessDeclarationsHaveNoKey(t *testing.T) {
	res := analyzeSources(sourceFile("pkg/m/m.go", goldenSource))
	if _, ok := cyclomaticOf(t, res, "Function", "m.external", "pkg/m/m.go"); ok {
		t.Error("body-less function must carry no cyclomatic key")
	}
	if _, ok := cyclomaticOf(t, res, "Method", "m.S.externalMethod", "pkg/m/m.go"); ok {
		t.Error("body-less method must carry no cyclomatic key")
	}
}

func TestCyclomaticFunctionLiteralsAreNotNodes(t *testing.T) {
	res := analyzeSources(sourceFile("pkg/m/m.go", goldenSource))
	// A package-level literal belongs to no node: no node is invented for it
	// and its `if` leaks into no other declaration.
	for _, n := range res.Nodes {
		if strings.Contains(n.QualifiedName, "handler") {
			t.Fatalf("a function literal must not become a node: %+v", n)
		}
	}
	wantCyclomatic(t, res, "Function", "m.empty", "pkg/m/m.go", 1)
	wantCyclomatic(t, res, "Method", "m.S.Plain", "pkg/m/m.go", 1)
}

func TestCyclomaticOnTestNodes(t *testing.T) {
	res := analyzeSources(
		sourceFile("pkg/m/m_test.go", goldenTestSource),
	)
	const path = "pkg/m/m_test.go"
	wantCyclomatic(t, res, "Test", "m.TestTable", path, 4)         // for, if, &&
	wantCyclomatic(t, res, "Test", "m.TestEmpty", path, 1)         // empty body
	wantCyclomatic(t, res, "Function", "m.helperNotTest", path, 2) // invalid signature stays a Function
}

func TestCyclomaticOnlyNewAttributeAndSourceHashUnchanged(t *testing.T) {
	res := analyzeSources(sourceFile("pkg/m/m.go", goldenSource))
	file := findNodeAt(res.Nodes, "File", "pkg/m/m.go", "pkg/m/m.go")
	if file == nil {
		t.Fatal("File node missing")
	}
	if !reflect.DeepEqual(file.Attributes, map[string]any{"sourceHash": "hash-pkg/m/m.go"}) {
		t.Errorf("File attributes changed: %+v", file.Attributes)
	}
	for _, n := range res.Nodes {
		if n.Kind != "Function" && n.Kind != "Method" && n.Kind != "Test" {
			if _, has := n.Attributes["cyclomatic"]; has {
				t.Errorf("%s %s must not carry cyclomatic", n.Kind, n.QualifiedName)
			}
		}
		for key := range n.Attributes {
			if key != "cyclomatic" && key != "sourceHash" && key != "method" && key != "path" {
				t.Errorf("%s %s: unexpected attribute %q", n.Kind, n.QualifiedName, key)
			}
		}
	}
}

func TestCyclomaticIsDeterministic(t *testing.T) {
	first := analyzeSources(sourceFile("pkg/m/m.go", goldenSource), sourceFile("pkg/m/m_test.go", goldenTestSource))
	second := analyzeSources(sourceFile("pkg/m/m_test.go", goldenTestSource), sourceFile("pkg/m/m.go", goldenSource))
	if !reflect.DeepEqual(first.Nodes, second.Nodes) {
		t.Fatal("nodes (with cyclomatic) must not depend on input order")
	}
}

// bigBody builds `func big() { if a {} ... }` with n statements.
func bigBody(n int) string {
	return "package m\n\nfunc big() {\n" + strings.Repeat("if a {}\n", n) + "}\n"
}

func TestCyclomaticIsCappedAtOneHundredThousand(t *testing.T) {
	for _, tc := range []struct{ ifs, want int }{
		{99_998, 99_999},   // just under the cap
		{99_999, 100_000},  // exactly the cap
		{100_005, 100_000}, // over: capped, no extra diagnostic, no crash
	} {
		res := analyzeSources(sourceFile("m/big.go", bigBody(tc.ifs)))
		wantCyclomatic(t, res, "Function", "m.big", "m/big.go", tc.want)
		if len(res.Diagnostics) != 0 || len(res.Warnings) != 0 || res.State != "ready" {
			t.Errorf("%d ifs: the cap must raise no diagnostic or warning, got state=%s diagnostics=%+v warnings=%v",
				tc.ifs, res.State, res.Diagnostics, res.Warnings)
		}
	}
}

func TestCyclomaticStaysExactBeyondTheCallExtractionDepthGuard(t *testing.T) {
	const levels = 1200 // 2 AST levels each: far beyond MaxAstDepth (1000)
	src := "package m\n\nfunc deep() {\n" + strings.Repeat("if a {", levels) + strings.Repeat("}", levels) + "}\n"
	res := analyzeSources(sourceFile("m/deep.go", src))
	wantCyclomatic(t, res, "Function", "m.deep", "m/deep.go", levels+1)
	depth := 0
	for _, d := range res.Diagnostics {
		if d.Code == "GO_AST_DEPTH" {
			depth++
		}
	}
	if depth != 1 {
		t.Errorf("GO_AST_DEPTH must still be reported once for call extraction, got %d (%+v)", depth, res.Diagnostics)
	}
}
