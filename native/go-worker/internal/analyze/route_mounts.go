// route_mounts.go — where a router goes after it is built: the places that can change
// the path under which its routes are served.
//
// Five facts are read once over all analysed files (name based, so every error is
// towards a cap, never towards a `verified` route):
//   - mountedNames — functions whose result flows into an argument of a `Mount`,
//     `Handle`, `Handler` or `StripPrefix` call, through call arguments, a call-valued
//     callee, local variables and `return other()` (a chi or gorilla router that such a
//     function creates is not a root);
//   - the StripPrefix set — routers (local variables, package variables, results of
//     functions, parameters of the functions that pass them on) that flow into
//     `http.StripPrefix`: a router of any framework below StripPrefix is served under a
//     path that the registration does not carry, so its registrations are capped;
//   - the served set — routers handed directly to `ListenAndServe`, `Serve`, a
//     `Handler:` field or `x.Handler = ...`: they are roots;
//   - untraced — a `Mount` or two-argument `Handle` whose handler argument cannot be
//     pinned to one router (a parameter, a struct field, a map value, a range variable,
//     an index expression, a call of a function literal or of a function value): any
//     chi or gorilla router that is a root only because "no Mount uses it" and is not
//     served directly is capped. The same holds for a `StripPrefix` handler argument
//     that cannot be pinned (stripUntraced), for routers of every framework.
//
// Functions are identified by (package directory, name), methods by their name apart
// from the functions (route_trace.go), so a name that several packages reuse does not
// mix them. The StripPrefix propagation is a worklist over the call sites whose callee
// or arguments changed (route_strip.go), run to a fixed point.
package analyze

import (
	"go/ast"
)

const (
	whyStripped   = "the router is the handler of an http.StripPrefix call: its routes are served below a path prefix that is removed from the request path and is not read"
	whyUntraced   = "a Mount or Handle call of the analysed set takes a handler that cannot be traced to one router, so this router may be mounted under a prefix that is not read"
	whyStripUnk   = "a http.StripPrefix call of the analysed set takes a handler that cannot be traced to one router, so this router may be served below a path prefix that is removed and is not read"
	whyDefaultMux = "http.DefaultServeMux is stripped or mounted under a prefix that is not read"
	whyManual     = "the router's ServeHTTP is called inside a function literal: the request path may be changed before it, so its routes may be served below a prefix that is not read"
)

// callSite — a call with arguments, for the propagation of the StripPrefix set.
type callSite struct {
	file   *fileCtx
	callee fnKey
	call   *ast.CallExpr
	ops    []*operands    // one per argument, lazily computed
	sops   []*operands    // the same, result only (the served set), lazily computed
	fun    map[fnKey]bool // names the callee expression is made of, lazily computed
	recv   *operands      // what the receiver of a selector call reads, lazily computed
	queued bool
	enc    fnKey // the declared function that holds the call
	hasEnc bool
	// done — per argument: its operands are already stripped / its position is already
	// marked as a stripped parameter of the callee (both only ever happen once).
	stripDone, markDone []bool
}

// litParam — a parameter of a function literal inside the declared function fn.
type litParam struct {
	fn  fnKey
	obj *ast.Object
}

// paramAt — a parameter of a declared function: its object and its position.
type paramAt struct {
	obj      *ast.Object
	pos      int
	variadic bool
}

type mountIndex struct {
	strippedNames map[fnKey]bool
	strippedObjs  map[*ast.Object]bool
	strippedPkg   map[pkgName]bool
	strippedSel   map[string]bool
	// strippedParams — for functions, the positions of the parameters that receive a
	// StripPrefix router at some call: a router parameter at such a position is not a root.
	strippedParams map[fnKey]map[int]bool

	servedNames map[fnKey]bool
	servedObjs  map[*ast.Object]bool
	servedPkg   map[pkgName]bool
	servedSel   map[string]bool

	// untraced — a Mount or Handle call has a handler argument that is not traceable.
	untraced bool
	// stripUntraced — a StripPrefix call has a handler argument that is not traceable.
	stripUntraced bool
	// defaultMuxMoved — http.DefaultServeMux is stripped or mounted: the routes of
	// http.Handle and http.HandleFunc are served below a prefix that is not read.
	defaultMuxMoved bool

	returns map[fnKey]map[fnKey]bool // function → names its results are made of
	notify  func(key any)            // the solver's hook for a new fact (nil outside the solver)
}

func (m *mountIndex) strippedPkgVar(pk pkgKey, name string) bool {
	return m.strippedPkg[pkgName{pk: pk, name: name}] || (isExported(name) && m.strippedSel[name])
}

func (m *mountIndex) servedPkgVar(pk pkgKey, name string) bool {
	return m.servedPkg[pkgName{pk: pk, name: name}] || (isExported(name) && m.servedSel[name])
}

// strippedFunc / servedFunc — the function fi builds a router that is stripped / served.
func (m *mountIndex) strippedFunc(fi *funcInfo) bool { return m.strippedNames[declKey(fi)] }
func (m *mountIndex) servedFunc(fi *funcInfo) bool   { return m.servedNames[declKey(fi)] }

func calleeName(call *ast.CallExpr) string {
	switch f := call.Fun.(type) {
	case *ast.SelectorExpr:
		return f.Sel.Name
	case *ast.Ident:
		return f.Name
	}
	return ""
}

func (m *mountIndex) emit(key any) {
	if m.notify != nil {
		m.notify(key)
	}
}

func (m *mountIndex) addStripped(o *operands) {
	for n := range o.names {
		m.addStrippedName(n)
	}
	for n := range o.objs {
		if !m.strippedObjs[n] {
			m.strippedObjs[n] = true
			m.emit(n)
		}
	}
	for n := range o.pkgs {
		if !m.strippedPkg[n] {
			m.strippedPkg[n] = true
			m.emit(n)
		}
	}
	for n := range o.sels {
		if !m.strippedSel[n] {
			m.strippedSel[n] = true
			m.emit(selFact(n))
		}
	}
	if o.sels["DefaultServeMux"] {
		m.defaultMuxMoved = true
	}
}

// addStrippedName adds a function and, through `return other()`, what its results are made of.
func (m *mountIndex) addStrippedName(n fnKey) {
	if m.strippedNames[n] {
		return
	}
	m.strippedNames[n] = true
	m.emit(n)
	for r := range m.returns[n] {
		m.addStrippedName(r)
	}
}

func (m *mountIndex) touchesStripped(o *operands) bool {
	for n := range o.names {
		if m.strippedNames[n] {
			return true
		}
	}
	for n := range o.objs {
		if m.strippedObjs[n] {
			return true
		}
	}
	for n := range o.pkgs {
		if m.strippedPkg[n] {
			return true
		}
	}
	for n := range o.sels {
		if m.strippedSel[n] {
			return true
		}
	}
	return false
}

func (m *mountIndex) addServed(o *operands) {
	for n := range o.names {
		m.servedNames[n] = true
	}
	for n := range o.objs {
		if !m.servedObjs[n] {
			m.servedObjs[n] = true
			m.emit(servedObj{n})
		}
	}
	for n := range o.pkgs {
		m.servedPkg[n] = true
	}
	for n := range o.sels {
		m.servedSel[n] = true
	}
}

// buildMountIndex reads every analysed file once. It returns the index and the mounted
// names (see the file comment).
func buildMountIndex(actx *analysisContext, files []*fileCtx) (*mountIndex, map[fnKey]bool) {
	buildTracer(actx, files)
	m := &mountIndex{
		strippedNames: map[fnKey]bool{}, strippedObjs: map[*ast.Object]bool{}, strippedPkg: map[pkgName]bool{}, strippedSel: map[string]bool{},
		strippedParams: map[fnKey]map[int]bool{},
		servedNames:    map[fnKey]bool{}, servedObjs: map[*ast.Object]bool{}, servedPkg: map[pkgName]bool{}, servedSel: map[string]bool{},
	}
	mounted := newOperands()
	returns := map[fnKey]map[fnKey]bool{}       // function → names its results are made of
	servedReturns := map[fnKey]map[fnKey]bool{} // the same, read result only
	params := map[fnKey][]paramAt{}             // function → parameter objects with their positions
	var sites []*callSite

	var litParams []litParam // parameters of function literals, with the function that holds them
	for _, f := range files {
		if f.f == nil || f.noScopes {
			continue
		}
		var fnK fnKey
		inFunc := false
		litDepth := 0
		var stack []ast.Node
		ast.Inspect(f.f, func(n ast.Node) bool {
			if n == nil {
				switch stack[len(stack)-1].(type) {
				case *ast.FuncLit:
					litDepth--
				case *ast.FuncDecl:
					inFunc = false
				}
				stack = stack[:len(stack)-1]
				return true
			}
			stack = append(stack, n)
			switch v := n.(type) {
			case *ast.FuncDecl:
				fnK, inFunc = fnKey{dir: f.pkgKey.dir, name: v.Name.Name}, true
				if v.Recv != nil {
					fnK = fnKey{name: v.Name.Name, method: true}
				}
				if v.Type.Params != nil {
					pos := 0
					for _, field := range v.Type.Params.List {
						_, variadic := field.Type.(*ast.Ellipsis)
						if len(field.Names) == 0 {
							pos++
						}
						for _, name := range field.Names {
							if name.Obj != nil {
								params[fnK] = append(params[fnK], paramAt{obj: name.Obj, pos: pos, variadic: variadic})
							}
							pos++
						}
					}
				}
			case *ast.FuncLit:
				litDepth++
				if inFunc && v.Type.Params != nil {
					for _, field := range v.Type.Params.List {
						for _, name := range field.Names {
							if name.Obj != nil {
								litParams = append(litParams, litParam{fn: fnK, obj: name.Obj})
							}
						}
					}
				}
			case *ast.ReturnStmt:
				if inFunc && litDepth == 0 {
					o, so := newOperands(), newOperands()
					so.resultOnly = true
					for _, res := range v.Results {
						collectOperands(f, res, o, 0)
						collectOperands(f, res, so, 0)
					}
					if returns[fnK] == nil {
						returns[fnK], servedReturns[fnK] = map[fnKey]bool{}, map[fnKey]bool{}
					}
					for name := range o.names {
						returns[fnK][name] = true
					}
					for name := range so.names {
						servedReturns[fnK][name] = true
					}
				}
			case *ast.KeyValueExpr:
				if key, ok := v.Key.(*ast.Ident); ok && key.Name == "Handler" {
					o := newOperands()
					o.resultOnly = true
					collectOperands(f, v.Value, o, 0)
					m.addServed(o)
				}
			case *ast.AssignStmt:
				for i, lhs := range v.Lhs {
					if sel, ok := lhs.(*ast.SelectorExpr); ok && sel.Sel.Name == "Handler" && len(v.Lhs) == len(v.Rhs) {
						o := newOperands()
						o.resultOnly = true
						collectOperands(f, v.Rhs[i], o, 0)
						m.addServed(o)
					}
				}
			case *ast.CallExpr:
				callee := calleeName(v)
				switch callee {
				case "StripPrefix":
					for _, arg := range v.Args[min(1, len(v.Args)):] {
						o := newOperands()
						collectOperands(f, arg, o, 0)
						m.addStripped(o)
						if !traceable(f, arg, 0) {
							m.stripUntraced = true
						}
					}
				case "Mount", "Handle", "Handler":
					for _, arg := range v.Args {
						collectOperands(f, arg, mounted, 0)
					}
					if (callee == "Mount" || callee == "Handle") && len(v.Args) == 2 && !traceable(f, v.Args[1], 0) {
						m.untraced = true
					}
				}
				if serverCalls[callee] {
					o := newOperands()
					o.resultOnly = true
					for _, arg := range v.Args {
						collectOperands(f, arg, o, 0)
					}
					m.addServed(o)
				}
				if key, ok := f.callKey(v); ok && len(v.Args) > 0 {
					sites = append(sites, &callSite{file: f, callee: key, call: v, enc: fnK, hasEnc: inFunc})
				}
			}
			return true
		})
	}
	m.defaultMuxMoved = m.defaultMuxMoved || mounted.sels["DefaultServeMux"]

	// `return other(...)`: what a mounted (stripped) function returns is mounted too.
	mountedNames := closeOverReturns(mounted.names, returns)
	m.strippedNames = closeOverReturns(m.strippedNames, returns)

	m.returns = returns
	solveStrip(m, sites, params, returns, litParams)

	m.strippedNames = closeOverReturns(m.strippedNames, returns)
	m.servedNames = closeOverReturns(m.servedNames, servedReturns)
	return m, mountedNames
}

// closeOverReturns — names plus, until nothing changes, the names that the results of
// each named function are made of.
func closeOverReturns(names map[fnKey]bool, returns map[fnKey]map[fnKey]bool) map[fnKey]bool {
	out := make(map[fnKey]bool, len(names))
	var work []fnKey
	for n := range names {
		out[n] = true
		work = append(work, n)
	}
	for len(work) > 0 {
		fn := work[len(work)-1]
		work = work[:len(work)-1]
		for n := range returns[fn] {
			if !out[n] {
				out[n] = true
				work = append(work, n)
			}
		}
	}
	return out
}
