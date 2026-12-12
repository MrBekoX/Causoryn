// routes_env.go — which identifiers are proven routers: the framework constructors,
// the prefixes of groups and sub-routers, and the join rule of each framework.
// routes.go uses it to read a registration.
package analyze

import (
	"go/ast"
	"go/token"
	"path"
	"strconv"
	"strings"
)

// Frameworks whose registrations are read.
const (
	fwGin     = "gin"
	fwEcho    = "echo"
	fwChi     = "chi"
	fwHTTP    = "net/http"
	fwGorilla = "gorilla/mux"
)

// frameworkOf — the framework an import path belongs to.
func frameworkOf(importPath string) string {
	switch {
	case importPath == "github.com/gin-gonic/gin":
		return fwGin
	case importPath == "github.com/labstack/echo" || strings.HasPrefix(importPath, "github.com/labstack/echo/v"):
		return fwEcho
	case importPath == "github.com/go-chi/chi" || strings.HasPrefix(importPath, "github.com/go-chi/chi/v"):
		return fwChi
	case importPath == "net/http":
		return fwHTTP
	case importPath == "github.com/gorilla/mux":
		return fwGorilla
	}
	return ""
}

// routerInfo — what the worker proves about a router value: the framework and
// the path prefix of the routes registered on it (known = the prefix is read).
type routerInfo struct {
	id     *routerID // the router the value belongs to: a group or sub-router keeps its parent's
	fw     string
	prefix string
	known  bool
	why    string // why the prefix is not read (a router parameter of a helper that is not read)
	// gate — the first file on the way to this router (the file that declares the
	// package variable, a call site of a helper) that depends on the build
	// configuration: "" when there is none. A route on it is at most `heuristic`.
	gate string
	// root — a router that is a root only because nothing of the analysed set was found to
	// mount or strip it (a constructor result; groups of it are not). A chi or gorilla
	// root is capped by an untraceable Mount, a root of any framework by an untraceable
	// StripPrefix, unless it is served directly.
	root bool
}

// routerID — the identity of one router: every group and sub-router derived from it, and
// every copy of its value, carry the same pointer (route_dups.go).
type routerID struct{ _ byte }

// defaultMuxID — http.DefaultServeMux, whichever file registers on it.
var defaultMuxID routerID

// routeEnv — the router values of one function body.
type routeEnv struct {
	actx           *analysisContext
	fi             *funcInfo
	objs           map[*ast.Object]*routerInfo
	tainted        map[*ast.Object]bool    // reassigned or address-taken: not a proven value
	manual         map[*ast.Object]bool    // `x.ServeHTTP(...)` is called inside a function literal
	inLit          map[*ast.Object]bool    // declared inside a function literal: not what the function returns
	returned       map[*ast.Object]bool    // the variables a top-level return of the function hands out (lazy)
	returnedDirect map[*ast.Object]bool    // the same without the arguments of a returned call (lazy)
	mounts         map[*ast.Object][]mount // `recv.Mount(pattern, sub)` calls that mount a local router
	parents        map[ast.Node]ast.Node   // the parent of every call and selector expression
}

type mount struct {
	recv    ast.Expr
	pattern ast.Expr
}

// importPathOf — the import path an identifier names in the file, when it is an
// import and not hidden by a local declaration.
func (e *routeEnv) importPathOf(id *ast.Ident) (string, bool) {
	if id == nil || e.fi.file.boundLocally(id) {
		return "", false
	}
	imp, ok := e.fi.file.imports[id.Name]
	return imp.importPath, ok
}

// typeRouter — the router that a declared parameter type proves.
func (e *routeEnv) typeRouter(t ast.Expr) *routerInfo {
	if star, ok := t.(*ast.StarExpr); ok {
		t = star.X
	}
	sel, ok := t.(*ast.SelectorExpr)
	if !ok {
		return nil
	}
	pkg, ok := sel.X.(*ast.Ident)
	if !ok {
		return nil
	}
	importPath, ok := e.importPathOf(pkg)
	if !ok {
		return nil
	}
	fw := frameworkOf(importPath)
	switch {
	case fw == fwGin && sel.Sel.Name == "Engine", fw == fwEcho && sel.Sel.Name == "Echo", fw == fwHTTP && sel.Sel.Name == "ServeMux":
		return &routerInfo{fw: fw, known: true, id: &routerID{}}
	case fw == fwGin && (sel.Sel.Name == "RouterGroup" || sel.Sel.Name == "IRouter" || sel.Sel.Name == "IRoutes"),
		fw == fwEcho && sel.Sel.Name == "Group",
		fw == fwChi && (sel.Sel.Name == "Router" || sel.Sel.Name == "Mux"),
		fw == fwGorilla && sel.Sel.Name == "Router":
		return &routerInfo{fw: fw, id: &routerID{}}
	}
	return nil
}

func literalString(e ast.Expr) (string, bool) {
	lit, ok := e.(*ast.BasicLit)
	if !ok || lit.Kind != token.STRING {
		return "", false
	}
	value, err := strconv.Unquote(lit.Value)
	return value, err == nil
}

// joinPrefix — the path a framework registers for `rel` under `prefix`.
func joinPrefix(fw, prefix, rel string) string {
	switch fw {
	case fwGin:
		// gin routergroup.go joinPaths; the engine's base path is "/".
		base := prefix
		if base == "" {
			base = "/"
		}
		if rel == "" {
			return base
		}
		final := path.Join(base, rel)
		if rel[len(rel)-1] == '/' && final[len(final)-1] != '/' {
			return final + "/"
		}
		return final
	case fwChi, fwGorilla:
		// chi Mount registers `pattern + "*"` and Walk joins it with the sub-route
		// after replacing "/*/" by "/"; gorilla trims the right "/" of the prefix.
		return strings.TrimRight(prefix, "/") + rel
	}
	return prefix + rel // echo Group.prefix + path; net/http patterns as written
}

// maxRouterEvalDepth bounds chained router expression evaluation (`r.Group(...).Group(...)`).
const maxRouterEvalDepth = 32

// eval — the router that expr evaluates to (nil: not proven).
func (e *routeEnv) eval(expr ast.Expr) *routerInfo {
	return e.evalDepth(expr, 0)
}

func (e *routeEnv) evalDepth(expr ast.Expr, depth int) *routerInfo {
	if expr == nil || depth > maxRouterEvalDepth {
		return nil
	}
	switch v := expr.(type) {
	case *ast.ParenExpr:
		return e.evalDepth(v.X, depth+1)
	case *ast.Ident:
		if !e.fi.file.boundLocally(v) {
			return e.actx.pkgRouter(e.fi.file, v.Name) // not hidden by a local declaration: a package-level variable
		}
		if v.Obj == nil || e.tainted[v.Obj] {
			return nil
		}
		return e.objs[v.Obj]
	case *ast.SelectorExpr:
		if pkg, ok := v.X.(*ast.Ident); ok && v.Sel.Name == "DefaultServeMux" {
			if importPath, ok := e.importPathOf(pkg); ok && importPath == "net/http" {
				if e.actx.mounts.defaultMuxMoved {
					return &routerInfo{fw: fwHTTP, why: whyDefaultMux, id: &defaultMuxID}
				}
				return &routerInfo{fw: fwHTTP, known: true, id: &defaultMuxID}
			}
		}
	case *ast.CallExpr:
		return e.evalCall(v, depth+1)
	}
	return nil
}

func (e *routeEnv) evalCall(call *ast.CallExpr, depth int) *routerInfo {
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok {
		return nil
	}
	if pkg, isIdent := sel.X.(*ast.Ident); isIdent {
		if importPath, isImport := e.importPathOf(pkg); isImport {
			return e.constructor(frameworkOf(importPath), sel.Sel.Name)
		}
	}
	// gorilla: base.PathPrefix("/p").Subrouter()
	if sel.Sel.Name == "Subrouter" {
		inner, ok := sel.X.(*ast.CallExpr)
		if !ok {
			return nil
		}
		prefixSel, ok := inner.Fun.(*ast.SelectorExpr)
		if !ok || prefixSel.Sel.Name != "PathPrefix" {
			return nil
		}
		base := e.evalDepth(prefixSel.X, depth+1)
		if base == nil || base.fw != fwGorilla {
			return nil
		}
		lit, isLit := firstArgLiteral(inner)
		if !isLit || !base.known {
			return &routerInfo{fw: fwGorilla, gate: base.gate, id: base.id}
		}
		return &routerInfo{fw: fwGorilla, prefix: joinPrefix(fwGorilla, base.prefix, lit), known: true, gate: base.gate, id: base.id}
	}
	base := e.evalDepth(sel.X, depth+1)
	if base == nil {
		return nil
	}
	switch {
	case (base.fw == fwGin || base.fw == fwEcho) && sel.Sel.Name == "Group":
		lit, isLit := firstArgLiteral(call)
		if !isLit || !base.known {
			return &routerInfo{fw: base.fw, gate: base.gate, id: base.id}
		}
		return &routerInfo{fw: base.fw, prefix: joinPrefix(base.fw, base.prefix, lit), known: true, gate: base.gate, id: base.id}
	case base.fw == fwGin && sel.Sel.Name == "Use":
		inline := *base
		inline.root = false
		return &inline
	case base.fw == fwChi && sel.Sel.Name == "Route":
		lit, isLit := firstArgLiteral(call)
		if !isLit || !base.known {
			return &routerInfo{fw: fwChi, gate: base.gate, id: base.id}
		}
		return &routerInfo{fw: fwChi, prefix: joinPrefix(fwChi, base.prefix, lit), known: true, gate: base.gate, id: base.id}
	case base.fw == fwChi && (sel.Sel.Name == "Group" || sel.Sel.Name == "With"):
		inline := *base // an inline router: the prefix does not change
		inline.root = false
		return &inline
	}
	return nil
}

func firstArgLiteral(call *ast.CallExpr) (string, bool) {
	if len(call.Args) == 0 {
		return "", false
	}
	return literalString(call.Args[0])
}

// constructor — the root router that `pkg.name()` creates.
func (e *routeEnv) constructor(fw, name string) *routerInfo {
	switch {
	case fw == fwGin && (name == "New" || name == "Default"), fw == fwEcho && name == "New", fw == fwHTTP && name == "NewServeMux":
		// The result of a function that is an argument of http.StripPrefix is served below a stripped prefix.
		if e.actx.mounts.strippedFunc(e.fi) {
			return &routerInfo{fw: fw, why: whyStripped, id: &routerID{}}
		}
		return &routerInfo{fw: fw, known: true, root: true, id: &routerID{}}
	case fw == fwChi && (name == "NewRouter" || name == "NewMux"), fw == fwGorilla && name == "NewRouter":
		if e.actx.mounts.strippedFunc(e.fi) {
			return &routerInfo{fw: fw, why: whyStripped, id: &routerID{}}
		}
		// A router that a Mount/Handle call elsewhere may mount under a prefix is not a root.
		if e.actx.mountedNames[declKey(e.fi)] {
			return &routerInfo{fw: fw, id: &routerID{}}
		}
		return &routerInfo{fw: fw, known: true, root: true, id: &routerID{}}
	}
	return nil
}

// newRouteEnv — binding is the router that the parameter of a helper function
// (route_helpers.go) receives at one call site; nil reads every parameter by its type.
// Two passes over the body. The first records the parents of
// the calls (a gorilla chain), the variables that are reassigned or address-taken
// and the local routers that a Mount call mounts. The second binds the router
// values in source order (a closure parameter is bound when its call is visited,
// before the closure body).
func newRouteEnv(actx *analysisContext, fi *funcInfo, binding *routerInfo) *routeEnv {
	env := &routeEnv{
		actx:    actx,
		fi:      fi,
		objs:    map[*ast.Object]*routerInfo{},
		tainted: map[*ast.Object]bool{},
		manual:  map[*ast.Object]bool{},
		inLit:   map[*ast.Object]bool{},
		mounts:  map[*ast.Object][]mount{},
		parents: map[ast.Node]ast.Node{},
	}
	helper := actx.helpers.of(fi)
	if params := fi.decl.Type.Params; params != nil {
		pos := 0
		for _, field := range params.List {
			info := env.typeRouter(field.Type)
			if len(field.Names) == 0 {
				pos++
			}
			for _, name := range field.Names {
				at := pos
				pos++
				if info == nil || name.Obj == nil {
					continue
				}
				own := *info // each parameter is a router of its own, even when one type names several
				own.id = &routerID{}
				if actx.paramIDs == nil {
					actx.paramIDs = map[*routerID]bool{}
				}
				actx.paramIDs[own.id] = true
				info := &own
				if binding != nil && helper != nil && name.Obj == helper.param {
					copied := *binding // the router passed at one call site of the helper
					env.objs[name.Obj] = &copied
					continue
				}
				if info.known && actx.mounts.strippedParams[declKey(fi)][at] {
					// A call of this function passes a router that http.StripPrefix serves.
					env.objs[name.Obj] = &routerInfo{fw: info.fw, why: whyStripped, id: info.id}
					continue
				}
				if info.known && actx.mounts.stripUntraced && !env.served(name.Obj, info.fw) {
					// A router parameter of a function that nothing of the analysed set serves
					// directly: a call may pass a router that an untraced StripPrefix serves.
					env.objs[name.Obj] = &routerInfo{fw: info.fw, why: whyStripUnk, id: info.id}
					continue
				}
				env.objs[name.Obj] = info
			}
		}
	}
	var stack []ast.Node
	litDepth := 0
	ast.Inspect(fi.decl.Body, func(n ast.Node) bool {
		if n == nil {
			if _, isLit := stack[len(stack)-1].(*ast.FuncLit); isLit {
				litDepth--
			}
			stack = stack[:len(stack)-1]
			return true
		}
		switch n.(type) {
		case *ast.CallExpr, *ast.SelectorExpr:
			if len(stack) > 0 {
				env.parents[n] = stack[len(stack)-1]
			}
		}
		stack = append(stack, n)
		switch s := n.(type) {
		case *ast.FuncLit:
			litDepth++
		case *ast.AssignStmt:
			for _, lhs := range s.Lhs {
				if id, ok := lhs.(*ast.Ident); ok && id.Obj != nil && id.Obj.Decl == ast.Node(s) && litDepth > 0 {
					env.inLit[id.Obj] = true
				}
				if id, ok := lhs.(*ast.Ident); ok && id.Obj != nil && id.Obj.Decl != ast.Node(s) {
					env.tainted[id.Obj] = true // `x = ...` or a redeclaring `:=`
				}
			}
		case *ast.ValueSpec:
			for _, id := range s.Names {
				if id.Obj != nil && litDepth > 0 {
					env.inLit[id.Obj] = true
				}
			}
		case *ast.UnaryExpr:
			if id, ok := s.X.(*ast.Ident); ok && s.Op == token.AND && id.Obj != nil {
				env.tainted[id.Obj] = true
			}
		case *ast.RangeStmt:
			for _, x := range []ast.Expr{s.Key, s.Value} {
				if id, ok := x.(*ast.Ident); ok && id != nil && id.Obj != nil {
					env.tainted[id.Obj] = true
				}
			}
		case *ast.CallExpr:
			if sel, ok := s.Fun.(*ast.SelectorExpr); ok && sel.Sel.Name == "ServeHTTP" && litDepth > 0 {
				if id, ok := sel.X.(*ast.Ident); ok && id.Obj != nil {
					env.manual[id.Obj] = true
				}
			}
			if sel, ok := s.Fun.(*ast.SelectorExpr); ok && sel.Sel.Name == "Mount" && len(s.Args) >= 2 {
				if id, ok := s.Args[1].(*ast.Ident); ok && id.Obj != nil {
					env.mounts[id.Obj] = append(env.mounts[id.Obj], mount{recv: sel.X, pattern: s.Args[0]})
				}
			}
		}
		return true
	})
	ast.Inspect(fi.decl.Body, func(n ast.Node) bool {
		switch s := n.(type) {
		case *ast.AssignStmt:
			if s.Tok == token.DEFINE && len(s.Lhs) == len(s.Rhs) {
				for i, lhs := range s.Lhs {
					if id, ok := lhs.(*ast.Ident); ok && id.Obj != nil && id.Obj.Decl == ast.Node(s) {
						env.bind(id.Obj, s.Rhs[i])
					}
				}
			}
		case *ast.ValueSpec:
			if len(s.Names) == len(s.Values) {
				for i, id := range s.Names {
					if id.Obj != nil && id.Obj.Decl == ast.Node(s) {
						env.bind(id.Obj, s.Values[i])
					}
				}
			}
		case *ast.CallExpr:
			env.bindClosure(s)
		}
		return true
	})
	return env
}

// bind — the variable obj holds the router that expr evaluates to.
func (e *routeEnv) bind(obj *ast.Object, expr ast.Expr) {
	info := e.eval(expr)
	if info == nil {
		return
	}
	copied := *info
	mounts := e.mounts[obj]
	if len(mounts) > 0 && (copied.fw == fwChi || copied.fw == fwGorilla) {
		// A router mounted under a pattern: its routes are registered below that pattern.
		copied.known = false
		if len(mounts) == 1 {
			if recv := e.eval(mounts[0].recv); recv != nil && recv.known && recv.fw == copied.fw {
				if copied.gate == "" {
					copied.gate = recv.gate
				}
				if pattern, isLit := literalString(mounts[0].pattern); isLit {
					copied.prefix, copied.known = joinPrefix(copied.fw, recv.prefix, pattern), true
				}
			}
		}
	}
	switch {
	case e.actx.mounts.strippedObjs[obj]:
		copied.known, copied.why = false, whyStripped
	case e.manual[obj]:
		copied.known, copied.why = false, whyManual
	case copied.known && (copied.fw == fwChi || copied.fw == fwGorilla) && e.actx.mounts.mountedObjs[obj]:
		// An operand of a Mount call that wraps it (`r.Mount(p, mw(sub))`): mounted under a
		// pattern that the registration does not carry.
		copied.known, copied.why = false, whyUntraced
	case len(mounts) == 0 && copied.root && copied.known && e.actx.mounts.stripUntraced && !e.served(obj, copied.fw):
		copied.known, copied.why = false, whyStripUnk
	case len(mounts) == 0 && copied.root && copied.known && (copied.fw == fwChi || copied.fw == fwGorilla) && e.actx.mounts.untraced && !e.served(obj, copied.fw):
		copied.known, copied.why = false, whyUntraced
	}
	e.objs[obj] = &copied
}

// served — the router variable obj is handed directly to a server (ListenAndServe, a
// Server's Handler field), or is the result of a function whose call is.
//
// The function's own exemption holds for the routers that its `return` statements hand
// out, and not at all for a method whose name more than one declaration carries. A router
// is also served by the `Run` or `Start` of its engine (gin and echo only).
func (e *routeEnv) served(obj *ast.Object, fw string) bool {
	m := e.actx.mounts
	if m.servedObjs[obj] || (runServes(fw) && m.runObjs[obj]) {
		return true
	}
	if e.inLit[obj] || !m.servedFunc(e.fi, fw) {
		return false
	}
	if !m.servedNames[declKey(e.fi)] {
		// served only through the receiver of a Run/Start call: the router itself must be returned
		if e.returnedDirect == nil {
			e.returnedDirect = returnedObjsArgs(e.fi, false)
		}
		return e.returnedDirect[obj]
	}
	if e.returned == nil {
		e.returned = returnedObjs(e.fi)
	}
	return e.returned[obj]
}

// bindClosure — chi `r.Route(pattern, func(r chi.Router) { ... })` and
// `r.Group(func(r chi.Router) { ... })`: the closure parameter is a router with
// the prefix of the call.
func (e *routeEnv) bindClosure(call *ast.CallExpr) {
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok || (sel.Sel.Name != "Route" && sel.Sel.Name != "Group") || len(call.Args) == 0 {
		return
	}
	base := e.eval(sel.X)
	if base == nil || base.fw != fwChi {
		return
	}
	lit, ok := call.Args[len(call.Args)-1].(*ast.FuncLit)
	if !ok || lit.Type.Params == nil || len(lit.Type.Params.List) != 1 || len(lit.Type.Params.List[0].Names) != 1 {
		return
	}
	param := lit.Type.Params.List[0].Names[0]
	if param.Obj == nil {
		return
	}
	info := *base
	if sel.Sel.Name == "Route" {
		pattern, isLit := "", false
		if len(call.Args) == 2 {
			pattern, isLit = literalString(call.Args[0])
		}
		if !isLit || !base.known {
			info = routerInfo{fw: fwChi, gate: base.gate, id: base.id}
		} else {
			info.prefix = joinPrefix(fwChi, base.prefix, pattern)
		}
	}
	e.objs[param.Obj] = &info
}
