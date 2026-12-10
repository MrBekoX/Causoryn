// route_operands.go — the name based trace behind route_mounts.go: what an expression
// reads on its way to a handler argument.
package analyze

import (
	"go/ast"
	"go/token"
)

// pkgName — a package-level identifier of one package.
type pkgName struct {
	pk   pkgKey
	name string
}

// operands — what an expression reads on its way to a handler argument.
type operands struct {
	names map[string]bool      // functions called (their results flow into the expression)
	objs  map[*ast.Object]bool // local variables read
	pkgs  map[pkgName]bool     // package-level names of the package of the file
	sels  map[string]bool      // `pkg.Name` selectors of an imported package
}

func newOperands() *operands {
	return &operands{names: map[string]bool{}, objs: map[*ast.Object]bool{}, pkgs: map[pkgName]bool{}, sels: map[string]bool{}}
}

// maxOperandDepth — bound on call nesting and on local variable chains.
const maxOperandDepth = 6

// collectOperands adds what e reads to out: the callees of every call in it (also
// through call arguments and a call-valued callee), the local variables it names (and,
// through their declarations, what they were made of), the package-level names and the
// selectors of imported packages.
func collectOperands(f *fileCtx, e ast.Expr, out *operands, depth int) {
	if e == nil || depth > maxOperandDepth {
		return
	}
	switch v := e.(type) {
	case *ast.ParenExpr:
		collectOperands(f, v.X, out, depth+1)
	case *ast.UnaryExpr:
		collectOperands(f, v.X, out, depth+1)
	case *ast.StarExpr:
		collectOperands(f, v.X, out, depth+1)
	case *ast.TypeAssertExpr:
		collectOperands(f, v.X, out, depth+1)
	case *ast.IndexExpr:
		collectOperands(f, v.X, out, depth+1)
	case *ast.KeyValueExpr:
		collectOperands(f, v.Value, out, depth+1)
	case *ast.CompositeLit:
		for _, elt := range v.Elts {
			collectOperands(f, elt, out, depth+1)
		}
	case *ast.CallExpr:
		switch fn := v.Fun.(type) {
		case *ast.Ident:
			out.names[fn.Name] = true
		case *ast.SelectorExpr:
			if id, ok := fn.X.(*ast.Ident); !ok || !f.isImportName(id) {
				out.names[fn.Sel.Name] = true
				collectOperands(f, fn.X, out, depth+1)
			} else if frameworkOf(f.imports[id.Name].importPath) == "" || fn.Sel.Name == "StripPrefix" {
				out.names[fn.Sel.Name] = true // a function of another package (of the module, or a library)
			} // else: a constructor or adapter of a claimed framework (chi.NewRouter, http.HandlerFunc)
		default:
			collectOperands(f, v.Fun, out, depth+1)
		}
		for _, arg := range v.Args {
			collectOperands(f, arg, out, depth+1)
		}
	case *ast.Ident:
		if v.Name == "_" || v.Name == "nil" {
			return
		}
		if !f.boundLocally(v) {
			out.pkgs[pkgName{pk: f.pkgKey, name: v.Name}] = true
			return
		}
		if v.Obj == nil || out.objs[v.Obj] {
			return
		}
		out.objs[v.Obj] = true
		switch d := v.Obj.Decl.(type) {
		case *ast.AssignStmt:
			if len(d.Lhs) == len(d.Rhs) {
				for i, lhs := range d.Lhs {
					if id, ok := lhs.(*ast.Ident); ok && id.Obj == v.Obj {
						collectOperands(f, d.Rhs[i], out, depth+1)
					}
				}
			} else if len(d.Rhs) == 1 {
				collectOperands(f, d.Rhs[0], out, depth+1)
			}
		case *ast.ValueSpec:
			if len(d.Names) == len(d.Values) {
				for i, id := range d.Names {
					if id.Obj == v.Obj {
						collectOperands(f, d.Values[i], out, depth+1)
					}
				}
			} else if len(d.Values) == 1 {
				collectOperands(f, d.Values[0], out, depth+1)
			}
		}
	case *ast.SelectorExpr:
		if id, ok := v.X.(*ast.Ident); ok && f.isImportName(id) {
			out.sels[v.Sel.Name] = true
			return
		}
		collectOperands(f, v.X, out, depth+1)
	}
}

// isImportName — the identifier names an import of the file (and no local or package
// declaration hides it).
func (f *fileCtx) isImportName(id *ast.Ident) bool {
	if f.boundLocally(id) {
		return false
	}
	_, ok := f.imports[id.Name]
	return ok && id.Obj == nil
}

// traceable — whether the handler argument e of a Mount or Handle call can be pinned to
// the routers that flow into it by the name based trace (collectOperands): a call of a
// named function, a package-level variable, an imported package's variable, a local
// variable made from such values. A parameter, a struct field, a map or slice element, a
// range variable or any other expression is not.
func traceable(f *fileCtx, e ast.Expr, depth int) bool {
	if depth > maxOperandDepth {
		return false
	}
	switch v := e.(type) {
	case *ast.ParenExpr:
		return traceable(f, v.X, depth+1)
	case *ast.UnaryExpr:
		return v.Op != token.RANGE && traceable(f, v.X, depth+1)
	case *ast.StarExpr:
		return traceable(f, v.X, depth+1)
	case *ast.FuncLit:
		return true
	case *ast.CompositeLit:
		for _, elt := range v.Elts {
			if kv, ok := elt.(*ast.KeyValueExpr); ok {
				elt = kv.Value
			}
			if !traceable(f, elt, depth+1) {
				return false
			}
		}
		return true
	case *ast.CallExpr:
		switch fn := v.Fun.(type) {
		case *ast.Ident:
		case *ast.SelectorExpr:
			if id, ok := fn.X.(*ast.Ident); !ok || !f.isImportName(id) {
				if !traceable(f, fn.X, depth+1) {
					return false
				}
			}
		default:
			if !traceable(f, v.Fun, depth+1) {
				return false
			}
		}
		for _, arg := range v.Args {
			if !traceable(f, arg, depth+1) {
				return false
			}
		}
		return true
	case *ast.Ident:
		if v.Name == "nil" {
			return true
		}
		if !f.boundLocally(v) {
			return true // a package-level variable or function
		}
		switch d := v.Obj.Decl.(type) {
		case *ast.AssignStmt:
			if len(d.Lhs) == len(d.Rhs) {
				for i, lhs := range d.Lhs {
					if id, ok := lhs.(*ast.Ident); ok && id.Obj == v.Obj {
						return traceable(f, d.Rhs[i], depth+1)
					}
				}
			}
			if len(d.Rhs) == 1 {
				return traceable(f, d.Rhs[0], depth+1)
			}
		case *ast.ValueSpec:
			if len(d.Names) == len(d.Values) {
				for i, id := range d.Names {
					if id.Obj == v.Obj {
						return traceable(f, d.Values[i], depth+1)
					}
				}
			}
			if len(d.Values) == 1 {
				return traceable(f, d.Values[0], depth+1)
			}
		case *ast.FuncDecl:
			return true
		}
		return false // a parameter, a named result, a range variable, a variable without value
	case *ast.SelectorExpr:
		id, ok := v.X.(*ast.Ident)
		return ok && f.isImportName(id)
	}
	return false
}

// calleeNames — the names the callee expression of call is made of: the function named,
// or the functions that produced the value that is called (`strip("/x")(h)`, `s(h)` with
// `s := strip("/x")`).
func calleeNames(f *fileCtx, call *ast.CallExpr) map[string]bool {
	out := map[string]bool{}
	switch fn := call.Fun.(type) {
	case *ast.Ident:
		out[fn.Name] = true
		if f.boundLocally(fn) {
			o := newOperands()
			collectOperands(f, fn, o, 0)
			for n := range o.names {
				out[n] = true
			}
		}
	case *ast.SelectorExpr:
		out[fn.Sel.Name] = true
	default:
		o := newOperands()
		collectOperands(f, call.Fun, o, 0)
		for n := range o.names {
			out[n] = true
		}
	}
	return out
}
