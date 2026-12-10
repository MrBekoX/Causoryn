// route_helpers.go — a router group passed to a helper function.
//
//	func registerUsers(g *gin.RouterGroup) { g.GET("/users", list) }
//	func main() { r := gin.New(); api := r.Group("/api"); registerUsers(api) }
//
// The registrations inside such a helper are placed once per call site, with the
// prefix of the argument at that call site (read with the rules of a local router).
// A helper qualifies only when all of these hold; otherwise its registrations stay
// capped (a warning that names the reason, no Endpoint):
//   - it is a top-level function (not a method, not generic-instantiated) with exactly
//     one parameter of a group or router type of a framework whose prefix is not
//     known from the type (`*gin.RouterGroup`, `gin.IRouter`, `*echo.Group`,
//     `chi.Router`, `*mux.Router`), read through the imports of its file;
//   - the parameter is never assigned or address-taken, and is used only as the
//     receiver of a selector in the helper body itself (not inside a nested function
//     literal) or as the argument that another helper of this form takes;
//   - the function is called, never used as a value (not assigned, passed, stored,
//     instantiated or called from a package-level initialiser) anywhere in the
//     analysed set; each call is resolved `verified` to it (the same package, or
//     another package through a go.mod import), and there is at least one;
//   - the argument at every call site is a router or group of the same framework
//     whose full prefix is read (a call site inside another helper is read for each of
//     that helper's own call sites, to a depth of maxHelperDepth helper levels);
//   - no helper calls itself, directly or through other helpers.
package analyze

import (
	"fmt"
	"go/ast"
)

// maxHelperDepth — the number of nested helper levels a call-site argument may
// depend on (a helper called from a helper called from a helper ...).
const maxHelperDepth = 3

type routeHelper struct {
	fi       *funcInfo
	fw       string
	param    *ast.Object
	argIndex int
	passes   []*ast.CallExpr // calls in the body that take the parameter as an argument
	why      string          // set when the helper cannot be read (shape or use)

	state    int // 0 new, 1 resolving, 2 done
	cyclic   bool
	resolved bool
	infos    []routerInfo
}

type potentialSite struct {
	caller *funcInfo // nil: outside a function body (a package-level initialiser)
	call   *ast.CallExpr
}

type envKey struct {
	fi      *funcInfo
	binding routerInfo
	bound   bool
}

type helperIndex struct {
	byFunc    map[*funcInfo]*routeHelper
	byName    map[string][]*routeHelper
	byRef     map[NodeRef]*routeHelper
	valueUsed map[string]bool
	sites     map[string][]potentialSite
	envs      map[envKey]*routeEnv
}

// buildHelpers — the candidate helpers of the analysed set and every use of their names.
func buildHelpers(actx *analysisContext, funcs []*funcInfo, files []*fileCtx) *helperIndex {
	h := &helperIndex{
		byFunc: map[*funcInfo]*routeHelper{}, byName: map[string][]*routeHelper{}, byRef: map[NodeRef]*routeHelper{},
		valueUsed: map[string]bool{}, sites: map[string][]potentialSite{}, envs: map[envKey]*routeEnv{},
	}
	for _, fi := range funcs {
		if hp := candidateHelper(actx, fi); hp != nil {
			h.byFunc[fi] = hp
			h.byName[fi.name] = append(h.byName[fi.name], hp)
			h.byRef[NodeRef{Kind: funcKind(fi), QualifiedName: fi.qname, RelativePath: fi.file.relativePath}] = hp
		}
	}
	if len(h.byName) == 0 {
		return h
	}
	byDecl := map[*ast.FuncDecl]*funcInfo{}
	for _, fi := range funcs {
		byDecl[fi.decl] = fi
	}
	for _, f := range files {
		if f.f == nil {
			continue
		}
		for _, decl := range f.f.Decls {
			var caller *funcInfo
			if fd, ok := decl.(*ast.FuncDecl); ok {
				caller = byDecl[fd]
			}
			h.scanUses(decl, caller)
		}
	}
	return h
}

// candidateHelper — the shape of a helper: a top-level function with one unknown-prefix router parameter.
func candidateHelper(actx *analysisContext, fi *funcInfo) *routeHelper {
	if fi.recv != "" || fi.decl.Body == nil || fi.decl.Type.Params == nil || fi.name == "init" || fi.name == "main" || fi.isTest {
		return nil
	}
	env := &routeEnv{actx: actx, fi: fi}
	hp := &routeHelper{fi: fi}
	count, pos := 0, 0
	for _, field := range fi.decl.Type.Params.List {
		if len(field.Names) == 0 {
			pos++
			continue
		}
		info := env.typeRouter(field.Type)
		for _, name := range field.Names {
			if info != nil && !info.known {
				count++
				hp.fw, hp.param, hp.argIndex = info.fw, name.Obj, pos
				if name.Name == "_" || name.Obj == nil {
					return nil
				}
			}
			pos++
		}
	}
	if count != 1 {
		return nil
	}
	hp.checkParamUse()
	return hp
}

// checkParamUse — the parameter is used only as a selector receiver in the body itself,
// or as an argument of a call (verified later to be another helper).
func (hp *routeHelper) checkParamUse() {
	var stack []ast.Node
	litDepth := 0
	ast.Inspect(hp.fi.decl.Body, func(n ast.Node) bool {
		if n == nil {
			if _, isLit := stack[len(stack)-1].(*ast.FuncLit); isLit {
				litDepth--
			}
			stack = stack[:len(stack)-1]
			return true
		}
		if _, isLit := n.(*ast.FuncLit); isLit {
			litDepth++
		}
		if id, ok := n.(*ast.Ident); ok && id.Obj == hp.param && hp.why == "" && len(stack) > 0 {
			switch p := stack[len(stack)-1].(type) {
			case *ast.SelectorExpr:
				if p.X != ast.Expr(id) {
					hp.why = "the group parameter is used in a way that is not read"
				}
			case *ast.CallExpr:
				if p.Fun == ast.Expr(id) || p.Ellipsis.IsValid() {
					hp.why = "the group parameter is used in a way that is not read"
				} else {
					hp.passes = append(hp.passes, p)
				}
			default:
				hp.why = "the group parameter is assigned, stored or passed on in a way that is not read"
			}
			if hp.why == "" && litDepth > 0 {
				hp.why = "the group parameter is used inside a nested function literal"
			}
		}
		stack = append(stack, n)
		return true
	})
}

// scanUses — the calls to candidate helper names and every other use of those names in decl.
func (h *helperIndex) scanUses(decl ast.Decl, caller *funcInfo) {
	callee := map[*ast.Ident]bool{}
	var stack []ast.Node
	ast.Inspect(decl, func(n ast.Node) bool {
		if n == nil {
			stack = stack[:len(stack)-1]
			return true
		}
		switch v := n.(type) {
		case *ast.CallExpr:
			var name *ast.Ident
			switch f := v.Fun.(type) {
			case *ast.Ident:
				name = f
			case *ast.SelectorExpr:
				name = f.Sel
			}
			if name != nil && h.byName[name.Name] != nil {
				callee[name] = true
				h.sites[name.Name] = append(h.sites[name.Name], potentialSite{caller: caller, call: v})
			}
		case *ast.Ident:
			if h.byName[v.Name] != nil && !callee[v] {
				if fd, isDecl := stackTop(stack).(*ast.FuncDecl); !(isDecl && fd.Name == v) {
					h.valueUsed[v.Name] = true
				}
			}
		}
		stack = append(stack, n)
		return true
	})
}

func stackTop(stack []ast.Node) ast.Node {
	if len(stack) == 0 {
		return nil
	}
	return stack[len(stack)-1]
}

// of — the helper of fi (nil when fi is not a candidate).
func (h *helperIndex) of(fi *funcInfo) *routeHelper {
	if h == nil {
		return nil
	}
	return h.byFunc[fi]
}

// resolveHelper — the routers the parameter of the helper receives at its call sites,
// or the reason the helper is not read.
func (h *helperIndex) resolveHelper(actx *analysisContext, hp *routeHelper, depth int) ([]routerInfo, string) {
	switch {
	case hp.state == 2:
		if hp.resolved {
			return hp.infos, ""
		}
		return nil, hp.why
	case hp.state == 1:
		hp.cyclic = true
		return nil, "the helper calls itself, directly or through another helper"
	case depth > maxHelperDepth:
		return nil, fmt.Sprintf("the helper chain is deeper than %d levels", maxHelperDepth)
	}
	hp.state = 1
	infos, why := h.collect(actx, hp, depth)
	if hp.cyclic && why == "" {
		why = "the helper calls itself, directly or through another helper"
	}
	hp.state = 2
	if why == "" {
		hp.resolved, hp.infos = true, infos
		return infos, ""
	}
	if depth == 0 || hp.cyclic || hp.why != "" {
		hp.why = why // a failure that does not depend on the depth of the query is final
	} else {
		hp.state = 0
		return nil, why
	}
	return nil, hp.why
}

// collect — the router at every call site of hp.
func (h *helperIndex) collect(actx *analysisContext, hp *routeHelper, depth int) ([]routerInfo, string) {
	if hp.why != "" {
		return nil, hp.why
	}
	if h.valueUsed[hp.fi.name] {
		return nil, "the function is also used as a value (assigned, passed or stored)"
	}
	for _, call := range hp.passes {
		if !h.passesToHelper(actx, hp, call) {
			return nil, "the group parameter is passed to a function that is not a helper of this form"
		}
	}
	var infos []routerInfo
	found := false
	for _, site := range h.sites[hp.fi.name] {
		if site.caller == nil {
			return nil, "the function is called from a package-level initialiser"
		}
		target := classifyExpr(actx, site.caller, site.call.Fun)
		if target == nil || !targets(h, target, hp) {
			continue
		}
		if target.resolution != ResolutionVerified {
			return nil, "a call site of the function is not resolved with certainty"
		}
		if isTestFileName(site.caller.file.relativePath) {
			return nil, "a call site of the function is in a test file (the route exists only while the test runs)"
		}
		found = true
		if site.call.Ellipsis.IsValid() || hp.argIndex >= len(site.call.Args) {
			return nil, "a call site passes its arguments in a way that is not read"
		}
		bindings, why := h.bindingsOf(actx, site.caller, depth)
		if why != "" {
			return nil, why
		}
		for _, binding := range bindings {
			info := h.env(actx, site.caller, binding).eval(site.call.Args[hp.argIndex])
			if info == nil || !info.known || info.fw != hp.fw {
				return nil, "the router passed at a call site has no prefix that is read"
			}
			infos = append(infos, routerInfo{fw: info.fw, prefix: info.prefix, known: true, gate: firstGate(info.gate, site.caller.file), id: info.id})
		}
	}
	if !found {
		return nil, "the function has no call site in the analysed set"
	}
	return infos, ""
}

// targets — the call resolves to the helper (among its candidates).
func targets(h *helperIndex, target *callTarget, hp *routeHelper) bool {
	for _, ref := range target.refs() {
		if h.byRef[ref] == hp {
			return true
		}
	}
	return false
}

// passesToHelper — the call that takes hp's parameter is a call of a helper of this form
// at that argument position.
func (h *helperIndex) passesToHelper(actx *analysisContext, hp *routeHelper, call *ast.CallExpr) bool {
	target := classifyExpr(actx, hp.fi, call.Fun)
	if target == nil || target.resolution != ResolutionVerified {
		return false
	}
	for _, ref := range target.refs() {
		other := h.byRef[ref]
		if other == nil || other.fw != hp.fw || other.argIndex >= len(call.Args) {
			return false
		}
		for i, arg := range call.Args {
			if id, ok := arg.(*ast.Ident); ok && id.Obj == hp.param && i != other.argIndex {
				return false // the parameter is also passed at a position that is not a group
			}
		}
		if id, ok := call.Args[other.argIndex].(*ast.Ident); !ok || id.Obj != hp.param {
			return false
		}
	}
	return true
}

// bindingsOf — the values of the helper parameter of caller to read its calls with:
// one per call site of a caller that is itself a helper, none for any other function.
func (h *helperIndex) bindingsOf(actx *analysisContext, caller *funcInfo, depth int) ([]*routerInfo, string) {
	outer := h.byFunc[caller]
	if outer == nil {
		return []*routerInfo{nil}, ""
	}
	infos, why := h.resolveHelper(actx, outer, depth+1)
	if why != "" {
		if outer.state == 1 || outer.cyclic {
			return nil, why
		}
		return []*routerInfo{nil}, "" // the argument may not depend on the parameter: it is read without it
	}
	out := make([]*routerInfo, len(infos))
	for i := range infos {
		out[i] = &infos[i]
	}
	return out, ""
}

// env — the router environment of fn with its helper parameter bound to binding.
func (h *helperIndex) env(actx *analysisContext, fn *funcInfo, binding *routerInfo) *routeEnv {
	key := envKey{fi: fn}
	if binding != nil {
		key.binding, key.bound = *binding, true
	}
	if env, ok := h.envs[key]; ok {
		return env
	}
	env := newRouteEnv(actx, fn, binding)
	h.envs[key] = env
	return env
}

// envsOf — the router environments to read the registrations of fn with: one for each
// call site of a helper that is read, otherwise one in which the group is not read.
func (h *helperIndex) envsOf(actx *analysisContext, fn *funcInfo) []*routeEnv {
	hp := h.of(fn)
	if hp == nil {
		return []*routeEnv{newRouteEnv(actx, fn, nil)}
	}
	infos, why := h.resolveHelper(actx, hp, 0)
	if why != "" || len(infos) == 0 {
		if why == "" {
			why = "the function has no call site in the analysed set"
		}
		return []*routeEnv{h.env(actx, fn, &routerInfo{fw: hp.fw, why: why})}
	}
	envs := make([]*routeEnv, 0, len(infos))
	for i := range infos {
		envs = append(envs, h.env(actx, fn, &infos[i]))
	}
	return envs
}
