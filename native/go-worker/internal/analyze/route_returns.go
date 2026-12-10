// route_returns.go — the local variables that a function returns.
//
// A function that a server serves (`ListenAndServe(addr, build())`) serves what it
// returns. Only the routers that reach a top-level `return` statement are served with it;
// any other router of its body (a sub-router that a helper or a loop mounts) is not.
package analyze

import "go/ast"

// returnedObjs — the local variables whose value a top-level `return` statement of the
// function hands to the caller: the result-only operands of the returned expressions (not
// the receiver of a method call, not the elements of a composite literal), and, for a bare
// `return`, the named results with what is assigned to them.
func returnedObjs(fi *funcInfo) map[*ast.Object]bool { return returnedObjsArgs(fi, true) }

// returnedObjsArgs — returnedObjs; withArgs false leaves out the arguments of a returned call
// (`return wrap(r)` does not hand out r itself).
func returnedObjsArgs(fi *funcInfo, withArgs bool) map[*ast.Object]bool {
	out := map[*ast.Object]bool{}
	if fi.decl == nil || fi.decl.Body == nil {
		return out
	}
	o := newOperands()
	o.resultOnly = true
	o.noArgs = !withArgs
	ast.Inspect(fi.decl.Body, func(n ast.Node) bool {
		switch r := n.(type) {
		case *ast.FuncLit:
			return false
		case *ast.ReturnStmt:
			for _, res := range r.Results {
				collectOperands(fi.file, res, o, 0)
			}
			if len(r.Results) == 0 && fi.decl.Type.Results != nil {
				for _, field := range fi.decl.Type.Results.List {
					for _, name := range field.Names {
						collectOperands(fi.file, name, o, 0)
					}
				}
			}
		}
		return true
	})
	for obj := range o.objs {
		out[obj] = true
	}
	return out
}
