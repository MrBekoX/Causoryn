// testmain.go — a TestMain that can finish before it runs the tests.
//
// `go test` builds one binary for the package and its external test package; when a
// TestMain exists, the binary's main calls it and the tests run only when it calls
// `m.Run()` (testing package, "Main"; `go test -list` is answered inside m.Run too). A
// TestMain with a path that returns or calls os.Exit before m.Run, or that calls m.Run
// under a condition, may run no test at all (an environment gate:
// `if os.Getenv("X") == "" { os.Exit(0) }`). The tests of that directory are then no
// Test nodes (`goTestCandidate`, as for a file of another build configuration).
//
// Not read: a path that ends in `log.Fatal` or `panic` before m.Run, and a TestMain that
// hands `m` to another function (`goleak.VerifyTestMain(m)`, `os.Exit(run(m))`).
package analyze

import (
	"go/ast"
	"go/token"
)

const gateTestMain = "its package's TestMain can exit before m.Run, so `go test` may run none of its tests"

// isTestMain — `func TestMain(m *testing.M)` of a `_test.go` file.
func isTestMain(ctx *fileCtx, decl *ast.FuncDecl) bool {
	if decl.Recv != nil || decl.Name.Name != "TestMain" || decl.Body == nil || !isTestFileName(ctx.relativePath) {
		return false
	}
	binding := ctx.testingBinding()
	return isTestingPtrParam(decl, "M", binding.locals, binding.dot)
}

// testMainExitsEarly — a path of the TestMain leaves before `m.Run` runs the tests.
func testMainExitsEarly(ctx *fileCtx, decl *ast.FuncDecl) bool {
	param := ""
	if names := decl.Type.Params.List[0].Names; len(names) == 1 {
		param = names[0].Name
	}
	if param == "" || param == "_" {
		return true // m is not named: nothing runs the tests
	}
	osName := ""
	for name, imp := range ctx.imports {
		if imp.importPath == "os" {
			osName = name
		}
	}
	tm := testMainScan{param: param, osName: osName}
	// m.Run only through a function that m is handed to (`code := run(m)`): the first
	// statement that hands m on stands for m.Run, as in `os.Exit(run(m))` (not read).
	tm.handOnRuns = !has(decl.Body, tm.isRunDeep)
	switch tm.list(decl.Body.List) {
	case tmEarly:
		return true
	case tmNotFound:
		return !tm.paramUsed(decl.Body) // m is handed on: not read
	}
	return false
}

type tmState int

const (
	tmNotFound tmState = iota
	tmRuns             // the first statement that holds m.Run runs it on every path
	tmEarly            // a path leaves first, or m.Run is conditional
)

type testMainScan struct {
	param      string
	osName     string
	handOnRuns bool
}

// immediateLit — the function literal that the statement s calls at once (`func() { ... }()`,
// `os.Exit(func() int { ... }())`), outside other literals and the right operand of `&&`/`||`; nil unless s is an expression,
// assignment or declaration statement (a branch, loop, `select`, `defer` or `go` may not run it).
func immediateLit(s ast.Stmt) *ast.FuncLit {
	switch s.(type) {
	case *ast.ExprStmt, *ast.AssignStmt, *ast.DeclStmt:
	default:
		return nil // defer, go, if, switch, loops, select: the literal may not run
	}
	var lit *ast.FuncLit
	ast.Inspect(s, func(n ast.Node) bool {
		if lit != nil {
			return false
		}
		switch v := n.(type) {
		case *ast.BinaryExpr:
			if v.Op == token.LAND || v.Op == token.LOR {
				return false // the right operand may not run
			}
		case *ast.FuncLit:
			return false
		case *ast.CallExpr:
			if fl, ok := v.Fun.(*ast.FuncLit); ok {
				lit = fl
				return false
			}
		}
		return true
	})
	return lit
}

// isRunDeep — m.Run, also inside function literals.
func (t testMainScan) isRunDeep(n ast.Node) bool {
	found := false
	ast.Inspect(n, func(x ast.Node) bool {
		if found {
			return false
		}
		if x != nil && t.isRun(x) {
			found = true
		}
		return !found
	})
	return found
}

func (t testMainScan) isRun(n ast.Node) bool {
	call, ok := n.(*ast.CallExpr)
	if !ok {
		return false
	}
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok || sel.Sel.Name != "Run" {
		return false
	}
	id, ok := sel.X.(*ast.Ident)
	return ok && id.Name == t.param
}

func (t testMainScan) isExit(n ast.Node) bool {
	switch v := n.(type) {
	case *ast.ReturnStmt:
		return true
	case *ast.CallExpr:
		if sel, ok := v.Fun.(*ast.SelectorExpr); ok && sel.Sel.Name == "Exit" {
			id, isIdent := sel.X.(*ast.Ident)
			return isIdent && t.osName != "" && id.Name == t.osName
		}
	}
	return false
}

// has — a node of n (outside function literals) satisfies pred.
func has(n ast.Node, pred func(ast.Node) bool) bool {
	if n == nil {
		return false
	}
	found := false
	ast.Inspect(n, func(x ast.Node) bool {
		if found {
			return false
		}
		if _, isLit := x.(*ast.FuncLit); isLit {
			return false
		}
		if x != nil && pred(x) {
			found = true
		}
		return !found
	})
	return found
}

// hasUnconditional — a node of n (outside function literals and outside the
// short-circuited right operand of `&&`/`||`) satisfies pred.
func hasUnconditional(n ast.Node, pred func(ast.Node) bool) bool {
	if n == nil {
		return false
	}
	found := false
	var walk func(ast.Node)
	walk = func(node ast.Node) {
		if node == nil || found {
			return
		}
		ast.Inspect(node, func(x ast.Node) bool {
			if found || x == nil {
				return false
			}
			if _, isLit := x.(*ast.FuncLit); isLit {
				return false
			}
			if pred(x) {
				found = true
				return false
			}
			if bin, ok := x.(*ast.BinaryExpr); ok && (bin.Op == token.LAND || bin.Op == token.LOR) {
				walk(bin.X)
				return false // the right operand may be short-circuited
			}
			return true
		})
	}
	walk(n)
	return found
}

func (t testMainScan) isParam(n ast.Node) bool {
	id, ok := n.(*ast.Ident)
	return ok && id.Name == t.param
}

func (t testMainScan) list(stmts []ast.Stmt) tmState {
	for _, s := range stmts {
		if lit := immediateLit(s); lit != nil && lit.Body != nil && t.isRunDeep(lit.Body) {
			if st := t.list(lit.Body.List); st != tmNotFound { // the literal runs now: its statements decide
				return st
			}
			return tmEarly // m.Run deeper (a go statement, another literal): not read
		}
		if has(s, t.isRun) || (t.handOnRuns && t.handsOn(s)) {
			return t.classify(s)
		}
		if has(s, t.isExit) {
			if t.handsOn(s) {
				return tmRuns // `os.Exit(run(m))`: m is handed on, not read
			}
			return tmEarly
		}
	}
	return tmNotFound
}

// classify — the statement s holds m.Run: whether it runs on every path through s.
func (t testMainScan) classify(s ast.Stmt) tmState {
	switch v := s.(type) {
	case *ast.BlockStmt:
		return t.list(v.List)
	case *ast.LabeledStmt:
		return t.classify(v.Stmt)
	case *ast.IfStmt:
		if hasUnconditional(v.Init, t.isRun) || hasUnconditional(v.Cond, t.isRun) ||
			(t.handOnRuns && (hasUnconditional(v.Init, t.isParam) || hasUnconditional(v.Cond, t.isParam))) {
			return tmRuns
		}
		return tmEarly
	case *ast.SwitchStmt:
		if hasUnconditional(v.Init, t.isRun) || hasUnconditional(v.Tag, t.isRun) ||
			(t.handOnRuns && (hasUnconditional(v.Init, t.isParam) || hasUnconditional(v.Tag, t.isParam))) {
			return tmRuns
		}
		return tmEarly
	case *ast.ForStmt, *ast.RangeStmt, *ast.TypeSwitchStmt, *ast.SelectStmt, *ast.GoStmt, *ast.DeferStmt:
		return tmEarly
	}
	if hasUnconditional(s, t.isRun) || (t.handOnRuns && hasUnconditional(s, t.isParam)) {
		return tmRuns
	}
	return tmEarly
}

// handsOn — the statement s uses `m` (outside m.Run, which is not in s here).
func (t testMainScan) handsOn(s ast.Stmt) bool {
	return has(s, t.isParam)
}

// paramUsed — `m` appears in the body other than as the receiver of m.Run.
func (t testMainScan) paramUsed(body *ast.BlockStmt) bool {
	return has(body, t.isParam)
}
