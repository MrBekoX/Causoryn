// complexity.go — cyclomatic complexity of a declaration body (WP9c).
//
// attributes.cyclomatic = 1 + the decision points of the declaration's own
// body, counted in the same go/ast walk that measures the body depth (one
// ast.Walk per body, cached on the funcInfo; no second parse).
//
// Decision points (each occurrence once): every `if` (an `else if` is a nested
// if), every `for` form (three-clause, condition-only, infinite, range), each
// non-default `case` of a switch / type switch and each non-default `select`
// case, and the short-circuit operators `&&` / `||`. Not counted: `default`,
// plain `else`, `defer`, `go`, `goto` and labels, `break` / `continue` /
// `return`. `if err != nil` is an ordinary `if`.
//
// Nested bodies: only top-level `FuncDecl`s become nodes (Function, Method,
// Test), so a function literal is never a node and its decision points count
// toward the enclosing declaration; a literal outside any function (a
// package-level var) belongs to no node.
//
// Bounds: one linear pass per body. Bodies never overlap (Go has no nested
// declarations), so the total work is linear in the file size (MaxFileContentBytes).
// The value is capped at MaxCyclomatic without any diagnostic.
package analyze

import (
	"go/ast"
	"go/token"
)

// MaxCyclomatic — the cap of attributes.cyclomatic (WP9c spec section 4).
const MaxCyclomatic = 100_000

// bodyScan — one walk over a declaration body: the deepest AST nesting (the
// GO_AST_DEPTH guard of call extraction) and the number of decision points.
// Visit(nil) calls are Walk's exit signal; a non-nil visitor is always
// returned for a non-nil node, so the depth counter stays balanced.
type bodyScan struct {
	maxDepth  int
	depth     int
	decisions int
}

func (s *bodyScan) Visit(n ast.Node) ast.Visitor {
	if n == nil {
		s.depth--
		return nil
	}
	s.depth++
	if s.depth > s.maxDepth {
		s.maxDepth = s.depth
	}
	if isDecisionPoint(n) {
		s.decisions++
	}
	return s
}

// isDecisionPoint — whether n is one of the counted constructs.
func isDecisionPoint(n ast.Node) bool {
	switch v := n.(type) {
	case *ast.IfStmt, *ast.ForStmt, *ast.RangeStmt:
		return true
	case *ast.CaseClause:
		return v.List != nil // `default` has no expression list
	case *ast.CommClause:
		return v.Comm != nil // `default` of a select has no communication
	case *ast.BinaryExpr:
		return v.Op == token.LAND || v.Op == token.LOR
	}
	return false
}

// scan — the cached body scan of fi; nil for a declaration without a body.
func (fi *funcInfo) scan() *bodyScan {
	if fi.decl.Body == nil {
		return nil
	}
	if fi.scanned == nil {
		s := &bodyScan{}
		ast.Walk(s, fi.decl.Body)
		fi.scanned = s
	}
	return fi.scanned
}

// cyclomatic — 1 + the decision points of fi's body, capped; 0 (no attribute)
// for a declaration without a body.
func (fi *funcInfo) cyclomatic() int {
	s := fi.scan()
	if s == nil {
		return 0
	}
	return capCyclomatic(1 + s.decisions)
}

func capCyclomatic(n int) int {
	if n > MaxCyclomatic {
		return MaxCyclomatic
	}
	return n
}

// mergeCyclomatic — a node that several declarations share (two `init`
// functions of one file) keeps one value for the union of their bodies:
// 1 + D1 + D2, capped. An absent value counts as no decision points.
func mergeCyclomatic(existing, incoming map[string]any) {
	next, hasNext := incoming["cyclomatic"].(int)
	if !hasNext {
		return
	}
	current, hasCurrent := existing["cyclomatic"].(int)
	if !hasCurrent {
		existing["cyclomatic"] = next
		return
	}
	existing["cyclomatic"] = capCyclomatic(current + next - 1)
}
