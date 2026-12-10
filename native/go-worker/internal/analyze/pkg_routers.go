// pkg_routers.go — a package-level router variable.
//
//	var router = gin.Default()
//	func init() { router.GET("/ping", ping) }
//
// The identifier of a registration resolves to the package variable when no local
// declaration hides it (the scopes of go/parser, see fileCtx.boundLocally). The
// variable is a proven router only when all of these hold:
//   - it is declared once in the package, by `var name = <expr>`, and <expr> is
//     a router the worker proves (a framework constructor read through the imports
//     of its file, or a group of another proven package variable); a declaring file
//     with build constraints makes the registration's ROUTES_TO `heuristic`
//     (routerInfo.gate; see routeGate);
//   - no assignment to the name exists in the package: no `name = ...`, `name++`,
//     `for name = range`, `&name`; an exported name is also not assigned through any
//     selector `x.Name = ...` of the analysed set (so the variable is never rebound);
//   - for a chi or gorilla router, the name is used only as the receiver of a
//     selector, the handler argument of `ListenAndServe`/`Serve`, or the result of a
//     function that no `Mount`/`Handle`/`Handler`/`StripPrefix` call takes: any other
//     use (an argument of `Mount`, an alias, a store) may mount it under a prefix that
//     is not read, so its registrations are not placed.
//     An exported name is also classified by its `pkg.Name` uses in every analysed file
//     (xuseOf); a router of any framework that flows into `http.StripPrefix`, and a chi or
//     gorilla root that an untraceable Mount may place (route_mounts.go), is not placed either.
//
// Everything else is not proven: the registration is an ordinary call.
package analyze

import (
	"go/ast"
	"go/token"
)

// pkgRouterVar — one `var name = expr` of a package-level declaration.
type pkgRouterVar struct {
	file  *fileCtx
	expr  ast.Expr
	state int // 0 new, 1 being evaluated, 2 done
	info  *routerInfo
}

// pkgUse — how the files of a package use one variable name.
type pkgUse struct {
	assigned bool // rebound: assigned, incremented, ranged into or address-taken
	escaped  bool // used other than as a selector receiver or a server argument
	stripped bool // the result of a function whose call is an argument of http.StripPrefix
	manual   bool // `name.ServeHTTP(...)` is called inside a function literal
}

type pkgRouterIndex struct {
	files map[pkgKey][]*fileCtx
	decls map[pkgKey]map[string][]*pkgRouterVar
	uses  map[pkgKey]map[string]pkgUse
	// assignedSel — names assigned through a selector (`pkg.Name = ...`, `&pkg.Name`) anywhere.
	assignedSel map[string]bool
	selScanned  bool
	allFiles    []*fileCtx
	// xuses — how the files of every package use `pkg.Name` of an exported package
	// router variable, keyed by name and the directory of the declaring package.
	xuses    map[xuseKey]pkgUse
	xScanned bool
}

type xuseKey struct {
	dir  string
	name string
}

// buildPkgRouters — the package-level `var name = expr` declarations of every package.
func buildPkgRouters(files []*fileCtx) *pkgRouterIndex {
	idx := &pkgRouterIndex{
		files:    map[pkgKey][]*fileCtx{},
		decls:    map[pkgKey]map[string][]*pkgRouterVar{},
		uses:     map[pkgKey]map[string]pkgUse{},
		allFiles: files,
	}
	for _, f := range files {
		if f.f == nil || f.noScopes {
			continue
		}
		idx.files[f.pkgKey] = append(idx.files[f.pkgKey], f)
		for _, decl := range f.f.Decls {
			gen, ok := decl.(*ast.GenDecl)
			if !ok || gen.Tok != token.VAR {
				continue
			}
			for _, spec := range gen.Specs {
				vs, ok := spec.(*ast.ValueSpec)
				if !ok || len(vs.Names) != len(vs.Values) {
					continue
				}
				for i, name := range vs.Names {
					if idx.decls[f.pkgKey] == nil {
						idx.decls[f.pkgKey] = map[string][]*pkgRouterVar{}
					}
					idx.decls[f.pkgKey][name.Name] = append(idx.decls[f.pkgKey][name.Name], &pkgRouterVar{file: f, expr: vs.Values[i]})
				}
			}
		}
	}
	return idx
}

// pkgRouter — the router that the package variable `name` is, as seen from a
// registration in file from (nil: not proven).
func (a *analysisContext) pkgRouter(from *fileCtx, name string) *routerInfo {
	idx := a.pkgRouters
	if idx == nil {
		return nil
	}
	decls := idx.decls[from.pkgKey][name]
	if len(decls) != 1 {
		return nil
	}
	d := decls[0]
	if d.state == 1 {
		return nil // the initialisers refer to each other
	}
	if d.state == 0 {
		d.state = 1
		env := &routeEnv{
			actx:    a,
			fi:      &funcInfo{file: d.file, pkgKey: d.file.pkgKey},
			objs:    map[*ast.Object]*routerInfo{},
			tainted: map[*ast.Object]bool{},
			mounts:  map[*ast.Object][]mount{},
			parents: map[ast.Node]ast.Node{},
		}
		if info := env.eval(d.expr); info != nil {
			copied := *info
			copied.gate = firstGate(copied.gate, d.file)
			use := idx.useOf(a, d.file.pkgKey, name)
			if isExported(name) {
				x := idx.xuseOf(a, d.file.pkgKey.dir, name)
				use.escaped = use.escaped || x.escaped
				use.stripped = use.stripped || x.stripped
				use.manual = use.manual || x.manual
			}
			mi := a.mounts
			chiLike := copied.fw == fwChi || copied.fw == fwGorilla
			switch {
			case use.assigned || (isExported(name) && idx.selectorAssigned(name)):
				// rebound: the value of the initialiser is not what a registration sees
			case use.stripped || mi.strippedPkgVar(d.file.pkgKey, name):
				copied.known, copied.why = false, whyStripped
				d.info = &copied
			case use.manual:
				copied.known, copied.why = false, whyManual
				d.info = &copied
			case copied.root && copied.known && mi.stripUntraced && !mi.servedPkgVar(d.file.pkgKey, name, copied.fw):
				copied.known, copied.why = false, whyStripUnk
				d.info = &copied
			case use.escaped && chiLike:
				copied.known = false
				d.info = &copied
			case chiLike && copied.root && copied.known && mi.untraced && !mi.servedPkgVar(d.file.pkgKey, name, copied.fw):
				copied.known, copied.why = false, whyUntraced
				d.info = &copied
			default:
				d.info = &copied
			}
		}
		d.state = 2
	}
	if d.info == nil {
		return nil
	}
	copied := *d.info
	return &copied
}

func isExported(name string) bool {
	return name != "" && name[0] >= 'A' && name[0] <= 'Z'
}

// useOf — how the files of the package use the variable name (computed once per package).
func (idx *pkgRouterIndex) useOf(a *analysisContext, pk pkgKey, name string) pkgUse {
	uses, done := idx.uses[pk]
	if !done {
		uses = map[string]pkgUse{}
		names := idx.decls[pk]
		for _, f := range idx.files[pk] {
			scanPkgUses(a, f, names, uses)
		}
		idx.uses[pk] = uses
	}
	return uses[name]
}

// xuseOf — how the files of other packages use the exported variable `pkg.name` of the
// package in directory dir (computed once for the whole analysed set).
func (idx *pkgRouterIndex) xuseOf(a *analysisContext, dir, name string) pkgUse {
	if !idx.xScanned {
		idx.xScanned = true
		idx.xuses = map[xuseKey]pkgUse{}
		exported := map[string]bool{}
		for _, byName := range idx.decls {
			for n := range byName {
				if isExported(n) {
					exported[n] = true
				}
			}
		}
		if len(exported) > 0 {
			for _, f := range idx.allFiles {
				if f.f == nil || f.noScopes {
					continue
				}
				var stack []ast.Node
				ast.Inspect(f.f, func(n ast.Node) bool {
					if n == nil {
						stack = stack[:len(stack)-1]
						return true
					}
					if sel, ok := n.(*ast.SelectorExpr); ok && exported[sel.Sel.Name] && len(stack) > 0 {
						if id, isIdent := sel.X.(*ast.Ident); isIdent && f.isImportName(id) {
							spec := f.imports[id.Name]
							key := xuseKey{name: sel.Sel.Name}
							if spec.modMatched {
								key.dir = spec.modDir
							}
							idx.xuses[key] = classifyUse(a, f.pkgKey, idx.xuses[key], sel, stack)
						}
					}
					stack = append(stack, n)
					return true
				})
			}
		}
	}
	known, any := idx.xuses[xuseKey{dir: dir, name: name}], idx.xuses[xuseKey{name: name}]
	return pkgUse{
		assigned: known.assigned || any.assigned,
		escaped:  known.escaped || any.escaped,
		stripped: known.stripped || any.stripped,
		manual:   known.manual || any.manual,
	}
}

// selectorAssigned — whether `x.name` is assigned or address-taken anywhere in the analysed set.
func (idx *pkgRouterIndex) selectorAssigned(name string) bool {
	if !idx.selScanned {
		idx.selScanned = true
		idx.assignedSel = map[string]bool{}
		for _, f := range idx.allFiles {
			if f.f == nil {
				continue
			}
			ast.Inspect(f.f, func(n ast.Node) bool {
				switch s := n.(type) {
				case *ast.AssignStmt:
					if s.Tok != token.DEFINE {
						for _, lhs := range s.Lhs {
							markSelector(idx.assignedSel, lhs)
						}
					}
				case *ast.IncDecStmt:
					markSelector(idx.assignedSel, s.X)
				case *ast.UnaryExpr:
					if s.Op == token.AND {
						markSelector(idx.assignedSel, s.X)
					}
				case *ast.RangeStmt:
					if s.Tok == token.ASSIGN {
						markSelector(idx.assignedSel, s.Key)
						markSelector(idx.assignedSel, s.Value)
					}
				}
				return true
			})
		}
	}
	return idx.assignedSel[name]
}

func markSelector(set map[string]bool, e ast.Expr) {
	for {
		switch v := e.(type) {
		case *ast.ParenExpr:
			e = v.X
			continue
		case *ast.SelectorExpr:
			set[v.Sel.Name] = true
		}
		return
	}
}

// serverCalls — functions that take the handler of a server: passing a router to them
// does not mount it under another prefix.
var serverCalls = map[string]bool{"ListenAndServe": true, "ListenAndServeTLS": true, "Serve": true, "ServeTLS": true}

// scanPkgUses records how file f uses the package variables named in names.
func scanPkgUses(a *analysisContext, f *fileCtx, names map[string][]*pkgRouterVar, uses map[string]pkgUse) {
	var stack []ast.Node
	ast.Inspect(f.f, func(n ast.Node) bool {
		if n == nil {
			stack = stack[:len(stack)-1]
			return true
		}
		id, isIdent := n.(*ast.Ident)
		if isIdent && names[id.Name] != nil && !f.boundLocally(id) && len(stack) > 0 {
			noteUse(a, f.pkgKey, uses, id, stack)
		}
		stack = append(stack, n)
		return true
	})
}

// noteUse classifies one reference to a package variable by its parent node.
func noteUse(a *analysisContext, pk pkgKey, uses map[string]pkgUse, id *ast.Ident, stack []ast.Node) {
	uses[id.Name] = classifyUse(a, pk, uses[id.Name], id, stack)
}

// classifyUse — the use after one more reference `id` (an identifier, or the
// `pkg.Name` selector of another package) whose ancestors are stack.
func classifyUse(a *analysisContext, pk pkgKey, use pkgUse, id ast.Expr, stack []ast.Node) pkgUse {
	switch p := stack[len(stack)-1].(type) {
	case *ast.ReturnStmt:
		// The result of a function that is mounted elsewhere is mounted too.
		key, inDecl := enclosingFunc(pk, stack)
		if !inDecl || a.mountedNames[key] {
			use.escaped = true
		}
		if inDecl && a.mounts.strippedNames[key] {
			use.stripped = true
		}
	case *ast.SelectorExpr:
		if p.Sel == id {
			return use // a field or method of another value
		}
		if p.Sel.Name == "ServeHTTP" && inFuncLit(stack) {
			use.manual = true // the request path may be changed before it
		}
	case *ast.ValueSpec:
		for _, name := range p.Names {
			if ast.Expr(name) == id {
				return use // the declaration itself
			}
		}
		use.escaped = true
	case *ast.CallExpr:
		if p.Fun != id && !serverCall(p) {
			use.escaped = true
		}
	case *ast.AssignStmt:
		for _, lhs := range p.Lhs {
			if lhs == id {
				use.assigned = p.Tok != token.DEFINE || use.assigned
			}
		}
		use.escaped = true
	case *ast.UnaryExpr:
		if p.Op == token.AND {
			use.assigned = true
		}
		use.escaped = true
	case *ast.IncDecStmt:
		use.assigned = true
	case *ast.RangeStmt:
		if p.Tok == token.ASSIGN && (p.Key == id || p.Value == id) {
			use.assigned = true
		}
		use.escaped = true
	case *ast.ParenExpr:
		use.assigned, use.escaped = true, true // `(name) = x`, `&(name)`: not read through parentheses
	default:
		use.escaped = true
	}
	return use
}

// serverCall — the call is `ListenAndServe(...)`, `http.Serve(...)` or the like.
func serverCall(call *ast.CallExpr) bool {
	switch f := call.Fun.(type) {
	case *ast.Ident:
		return serverCalls[f.Name]
	case *ast.SelectorExpr:
		return serverCalls[f.Sel.Name]
	}
	return false
}

// enclosingFunc — the key of the top-level function that directly encloses the node at the
// top of stack (false inside a function literal or outside a function).
func enclosingFunc(pk pkgKey, stack []ast.Node) (fnKey, bool) {
	for i := len(stack) - 1; i >= 0; i-- {
		switch v := stack[i].(type) {
		case *ast.FuncLit:
			return fnKey{}, false
		case *ast.FuncDecl:
			if v.Recv != nil {
				return fnKey{name: v.Name.Name, method: true}, true
			}
			return fnKey{dir: pk.dir, name: v.Name.Name}, true
		}
	}
	return fnKey{}, false
}

// inFuncLit — the node at the top of stack lies inside a function literal.
func inFuncLit(stack []ast.Node) bool {
	for _, n := range stack {
		if _, ok := n.(*ast.FuncLit); ok {
			return true
		}
	}
	return false
}
