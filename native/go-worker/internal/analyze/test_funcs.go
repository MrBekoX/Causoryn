// test_funcs.go — recognition of Go test functions (Test nodes, TESTS edges).
//
// The rule is the one `go test` applies (cmd/go/internal/load/test.go isTest +
// isTestFunc, `go help testfunc`):
//   - the declaration lives in a `_test.go` file that the go tool does not
//     ignore (names starting with "_" or "." are ignored);
//   - no receiver, no type parameters, no results;
//   - the name is "Test"/"Fuzz" followed by nothing or by a rune that is not a
//     lowercase letter ("Test_x", "TestÄ" and "Test" are tests, "Testfoo" is not);
//   - exactly one parameter of type *testing.T (Test) or *testing.F (Fuzz),
//     where "testing" is the local name the file binds to the import path
//     "testing" (alias, or a dot import for the unqualified *T / *F).
//
// TestMain, BenchmarkXxx (not run by a plain `go test`) and ExampleXxx stay
// Function nodes. FuzzXxx is a Test because a plain `go test` runs fuzz targets
// over their seed corpus. Build constraints and GOOS/GOARCH file-name suffixes
// are not evaluated (the worker has no build context).
package analyze

import (
	"go/ast"
	"path"
	"strings"
	"unicode"
	"unicode/utf8"
)

// isTestFileName — a `_test.go` file name the go tool compiles into a test
// binary (files starting with "_" or "." are ignored by the go tool).
func isTestFileName(relativePath string) bool {
	base := path.Base(relativePath)
	if !strings.HasSuffix(base, "_test.go") || len(base) == len("_test.go") {
		return false
	}
	return base[0] != '_' && base[0] != '.'
}

// hasTestPrefix — the `go test` name rule: prefix followed by nothing or by a
// rune that is not a lowercase letter.
func hasTestPrefix(name, prefix string) bool {
	if !strings.HasPrefix(name, prefix) {
		return false
	}
	if len(name) == len(prefix) {
		return true
	}
	r, _ := utf8.DecodeRuneInString(name[len(prefix):])
	return !unicode.IsLower(r)
}

// testingBinding — the local names of the "testing" import of a file and
// whether it is dot-imported; computed once per file.
type testingBinding struct {
	locals map[string]bool
	dot    bool
}

func (ctx *fileCtx) testingBinding() *testingBinding {
	if ctx.testing == nil {
		locals, dot := testingBindings(ctx.f)
		ctx.testing = &testingBinding{locals: locals, dot: dot}
	}
	return ctx.testing
}

// testingBindings scans the imports of f for the path "testing".
func testingBindings(f *ast.File) (locals map[string]bool, dot bool) {
	locals = map[string]bool{}
	for _, imp := range f.Imports {
		if imp.Path == nil || imp.Path.Value != `"testing"` {
			continue
		}
		switch {
		case imp.Name == nil:
			locals["testing"] = true
		case imp.Name.Name == ".":
			dot = true
		case imp.Name.Name != "_":
			locals[imp.Name.Name] = true
		}
	}
	return locals, dot
}

// isTestingPtrParam — the single parameter is `*testing.<typeName>` (through
// the file's "testing" binding) or `*<typeName>` for a dot import.
func isTestingPtrParam(decl *ast.FuncDecl, typeName string, locals map[string]bool, dot bool) bool {
	params := decl.Type.Params
	if params == nil || len(params.List) != 1 || len(params.List[0].Names) > 1 {
		return false
	}
	star, ok := params.List[0].Type.(*ast.StarExpr)
	if !ok {
		return false
	}
	switch x := star.X.(type) {
	case *ast.SelectorExpr:
		pkg, isIdent := x.X.(*ast.Ident)
		return isIdent && locals[pkg.Name] && x.Sel.Name == typeName
	case *ast.Ident:
		return dot && x.Name == typeName
	}
	return false
}

// isGoTestFunc — whether decl is a test function that `go test` runs as a unit
// test: TestXxx(*testing.T) or FuzzXxx(*testing.F) in a `_test.go` file.
func isGoTestFunc(ctx *fileCtx, decl *ast.FuncDecl) bool {
	if decl.Recv != nil || !isTestFileName(ctx.relativePath) {
		return false
	}
	if decl.Type.TypeParams != nil && decl.Type.TypeParams.NumFields() > 0 {
		return false
	}
	if decl.Type.Results != nil && len(decl.Type.Results.List) > 0 {
		return false
	}
	name := decl.Name.Name
	var typeName string
	switch {
	case name == "TestMain":
		return false
	case hasTestPrefix(name, "Test"):
		typeName = "T"
	case hasTestPrefix(name, "Fuzz"):
		typeName = "F"
	default:
		return false
	}
	binding := ctx.testingBinding()
	return isTestingPtrParam(decl, typeName, binding.locals, binding.dot)
}
