// route_ctors.go — which calls are constructors of an in-house type (what such a constructor is
// given it stores, it does not serve).
package analyze

import (
	"go/ast"
	"go/token"
	"strings"
)

// structCtor — every function of the analysed set that the call names is a constructor of a
// named type of its package: it returns a single pointer to one
// (`func New(app http.Handler, base string) *Server`), or every `return` of its body is a
// composite literal of one (`return &Server{...}`, `return Server{...}`), whatever result type
// it declares (`http.Handler`). A middleware (`return http.HandlerFunc(...)`, `return next`)
// is none.
func (f *fileCtx) structCtor(call *ast.CallExpr) bool {
	key, ok := f.callKey(call)
	if !ok || key.method || strings.HasPrefix(key.dir, "ext:") || f.tr == nil || f.tr.actx == nil {
		return false
	}
	found := false
	for _, pk := range f.tr.actx.pkgsByDir[key.dir] {
		for _, fi := range f.tr.actx.pkgFuncs[pk][key.name] {
			if !f.tr.actx.isConstructor(fi, 0) {
				return false
			}
			found = true
		}
	}
	return found
}

// declaresPointerResult — fd declares one result, a pointer to a plain type name.
func declaresPointerResult(fd *ast.FuncDecl) bool {
	res := fd.Type.Results
	if res == nil || len(res.List) != 1 || len(res.List[0].Names) > 1 {
		return false
	}
	star, ok := res.List[0].Type.(*ast.StarExpr)
	if !ok {
		return false
	}
	_, ok = star.X.(*ast.Ident)
	return ok
}

// namedLiteral — e is a composite literal of a plain type name (`T{...}`, `&T{...}`), or a local
// variable that is declared by `:=` or `var` from one.
func namedLiteral(e ast.Expr) bool {
	e = ast.Unparen(e)
	if id, ok := e.(*ast.Ident); ok && id.Obj != nil {
		switch d := id.Obj.Decl.(type) {
		case *ast.AssignStmt:
			if d.Tok != token.DEFINE || len(d.Lhs) != len(d.Rhs) {
				return false
			}
			for i, lhs := range d.Lhs {
				if l, ok := lhs.(*ast.Ident); ok && l.Obj == id.Obj {
					return namedLiteral(d.Rhs[i])
				}
			}
		case *ast.ValueSpec:
			for i, n := range d.Names {
				if n.Obj == id.Obj && len(d.Names) == len(d.Values) {
					return namedLiteral(d.Values[i])
				}
			}
		}
		return false
	}
	if u, isAddr := e.(*ast.UnaryExpr); isAddr && u.Op == token.AND {
		e = ast.Unparen(u.X)
	}
	lit, isLit := e.(*ast.CompositeLit)
	if !isLit {
		return false
	}
	_, named := lit.Type.(*ast.Ident)
	return named
}

// isConstructor — fi is a function that returns a single pointer to a plain type name, or whose
// every `return` gives a composite literal of one or the call of such a constructor of its package
// (`return build(app, base)`).
func (a *analysisContext) isConstructor(fi *funcInfo, depth int) bool {
	if fi.recv != "" {
		return false
	}
	if declaresPointerResult(fi.decl) {
		return true
	}
	fd := fi.decl
	if depth > 3 || fd.Body == nil || fd.Type.Results == nil || len(fd.Type.Results.List) != 1 || len(fd.Type.Results.List[0].Names) > 1 {
		return false
	}
	returns, ok := 0, true
	ast.Inspect(fd.Body, func(n ast.Node) bool {
		switch v := n.(type) {
		case *ast.FuncLit:
			return false
		case *ast.ReturnStmt:
			returns++
			if len(v.Results) != 1 || !a.constructorValue(fi, v.Results[0], depth) {
				ok = false
			}
		}
		return ok
	})
	return ok && returns > 0
}

// constructorValue — e is a composite literal of a plain type name or a call of a constructor of
// the package of fi.
func (a *analysisContext) constructorValue(fi *funcInfo, e ast.Expr, depth int) bool {
	if namedLiteral(e) {
		return true
	}
	call, ok := ast.Unparen(e).(*ast.CallExpr)
	if !ok {
		return false
	}
	id, ok := call.Fun.(*ast.Ident)
	if !ok || id.Obj != nil && fi.file.boundLocally(id) {
		return false
	}
	decls := a.pkgFuncs[fi.pkgKey][id.Name]
	if len(decls) == 0 {
		return false
	}
	for _, d := range decls {
		if !a.isConstructor(d, depth+1) {
			return false
		}
	}
	return true
}
