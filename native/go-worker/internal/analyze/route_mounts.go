// route_mounts.go — where a router goes after it is built: the places that can change
// the path under which its routes are served.
//
// Four facts are read once over all analysed files (name based, so every error is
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
//     an index expression): any chi or gorilla router that is a root only because "no
//     Mount uses it" and is not served directly is capped.
package analyze

import (
	"go/ast"
)

const (
	whyStripped = "the router is the handler of an http.StripPrefix call: its routes are served below a path prefix that is removed from the request path and is not read"
	whyUntraced = "a Mount or Handle call of the analysed set takes a handler that cannot be traced to one router, so this router may be mounted under a prefix that is not read"
)

// callSite — a call with arguments, for the propagation of the StripPrefix set.
type callSite struct {
	file   *fileCtx
	callee string
	call   *ast.CallExpr
	ops    []*operands     // one per argument, lazily computed
	fun    map[string]bool // names the callee expression is made of, lazily computed
	recv   *operands       // what the receiver of a selector call reads, lazily computed
}

// litParam — a parameter of a function literal inside the declared function fn.
type litParam struct {
	fn  string
	obj *ast.Object
}

// paramAt — a parameter of a declared function: its object and its position.
type paramAt struct {
	obj      *ast.Object
	pos      int
	variadic bool
}

type mountIndex struct {
	strippedNames map[string]bool
	strippedObjs  map[*ast.Object]bool
	strippedPkg   map[pkgName]bool
	strippedSel   map[string]bool
	// strippedParams — for functions (by name), the positions of the parameters that
	// receive a StripPrefix router at some call: a router parameter at such a position
	// is not a root.
	strippedParams map[string]map[int]bool

	servedNames map[string]bool
	servedObjs  map[*ast.Object]bool
	servedPkg   map[pkgName]bool
	servedSel   map[string]bool

	// untraced — a Mount or Handle call has a handler argument that is not traceable.
	untraced bool
}

func (m *mountIndex) strippedPkgVar(pk pkgKey, name string) bool {
	return m.strippedPkg[pkgName{pk: pk, name: name}] || (isExported(name) && m.strippedSel[name])
}

func (m *mountIndex) servedPkgVar(pk pkgKey, name string) bool {
	return m.servedPkg[pkgName{pk: pk, name: name}] || (isExported(name) && m.servedSel[name])
}

func calleeName(call *ast.CallExpr) string {
	switch f := call.Fun.(type) {
	case *ast.SelectorExpr:
		return f.Sel.Name
	case *ast.Ident:
		return f.Name
	}
	return ""
}

func (m *mountIndex) addStripped(o *operands) bool {
	grew := false
	for n := range o.names {
		if !m.strippedNames[n] {
			m.strippedNames[n], grew = true, true
		}
	}
	for n := range o.objs {
		if !m.strippedObjs[n] {
			m.strippedObjs[n], grew = true, true
		}
	}
	for n := range o.pkgs {
		if !m.strippedPkg[n] {
			m.strippedPkg[n], grew = true, true
		}
	}
	for n := range o.sels {
		if !m.strippedSel[n] {
			m.strippedSel[n], grew = true, true
		}
	}
	return grew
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
		m.servedObjs[n] = true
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
func buildMountIndex(files []*fileCtx) (*mountIndex, map[string]bool) {
	m := &mountIndex{
		strippedNames: map[string]bool{}, strippedObjs: map[*ast.Object]bool{}, strippedPkg: map[pkgName]bool{}, strippedSel: map[string]bool{},
		strippedParams: map[string]map[int]bool{},
		servedNames:    map[string]bool{}, servedObjs: map[*ast.Object]bool{}, servedPkg: map[pkgName]bool{}, servedSel: map[string]bool{},
	}
	mounted := newOperands()
	returns := map[string]map[string]bool{} // function name → names its results are made of
	params := map[string][]paramAt{}        // function name → parameter objects with their positions
	var sites []*callSite

	var litParams []litParam // parameters of function literals, with the function that holds them
	for _, f := range files {
		if f.f == nil || f.noScopes {
			continue
		}
		var fnName string
		litDepth := 0
		var stack []ast.Node
		ast.Inspect(f.f, func(n ast.Node) bool {
			if n == nil {
				switch stack[len(stack)-1].(type) {
				case *ast.FuncLit:
					litDepth--
				case *ast.FuncDecl:
					fnName = ""
				}
				stack = stack[:len(stack)-1]
				return true
			}
			stack = append(stack, n)
			switch v := n.(type) {
			case *ast.FuncDecl:
				fnName = v.Name.Name
				if v.Type.Params != nil {
					pos := 0
					for _, field := range v.Type.Params.List {
						_, variadic := field.Type.(*ast.Ellipsis)
						if len(field.Names) == 0 {
							pos++
						}
						for _, name := range field.Names {
							if name.Obj != nil {
								params[fnName] = append(params[fnName], paramAt{obj: name.Obj, pos: pos, variadic: variadic})
							}
							pos++
						}
					}
				}
			case *ast.FuncLit:
				litDepth++
				if fnName != "" && v.Type.Params != nil {
					for _, field := range v.Type.Params.List {
						for _, name := range field.Names {
							if name.Obj != nil {
								litParams = append(litParams, litParam{fn: fnName, obj: name.Obj})
							}
						}
					}
				}
			case *ast.ReturnStmt:
				if fnName != "" && litDepth == 0 {
					o := newOperands()
					for _, res := range v.Results {
						collectOperands(f, res, o, 0)
					}
					if returns[fnName] == nil {
						returns[fnName] = map[string]bool{}
					}
					for name := range o.names {
						returns[fnName][name] = true
					}
				}
			case *ast.KeyValueExpr:
				if key, ok := v.Key.(*ast.Ident); ok && key.Name == "Handler" {
					o := newOperands()
					collectOperands(f, v.Value, o, 0)
					m.addServed(o)
				}
			case *ast.AssignStmt:
				for i, lhs := range v.Lhs {
					if sel, ok := lhs.(*ast.SelectorExpr); ok && sel.Sel.Name == "Handler" && len(v.Lhs) == len(v.Rhs) {
						o := newOperands()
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
					for _, arg := range v.Args {
						collectOperands(f, arg, o, 0)
					}
					m.addServed(o)
				}
				if len(v.Args) > 0 {
					sites = append(sites, &callSite{file: f, callee: callee, call: v})
				}
			}
			return true
		})
	}

	// `return other(...)`: what a mounted (stripped, served) function returns is mounted too.
	mountedNames := closeOverReturns(mounted.names, returns)
	m.strippedNames = closeOverReturns(m.strippedNames, returns)
	m.servedNames = closeOverReturns(m.servedNames, returns)

	// A function that passes a parameter on to StripPrefix strips the argument at that
	// position of each of its calls; a function that receives a stripped router at a
	// position strips its own parameter there. A function whose literal takes a handler
	// and passes it to StripPrefix is a strip middleware: what it is applied to (a call of
	// its result, or the receiver of Use/With that takes it) is stripped.
	stripMW := map[string]bool{"StripPrefix": true}
	for round := 0; round < 8; round++ {
		changed := false
		for _, lp := range litParams {
			if m.strippedObjs[lp.obj] && !stripMW[lp.fn] {
				stripMW[lp.fn], changed = true, true
			}
		}
		for fn, produced := range returns { // a function that returns a strip middleware is one
			if stripMW[fn] {
				continue
			}
			for n := range produced {
				if stripMW[n] {
					stripMW[fn], changed = true, true
					break
				}
			}
		}
		for _, s := range sites {
			args := s.call.Args
			if s.ops == nil {
				s.ops = make([]*operands, len(args))
				for i, arg := range args {
					s.ops[i] = newOperands()
					if _, isLit := arg.(*ast.FuncLit); !isLit {
						collectOperands(s.file, arg, s.ops[i], 0)
					}
				}
				s.fun = calleeNames(s.file, s.call)
			}
			for _, p := range params[s.callee] {
				for i := p.pos; i < len(args) && (i == p.pos || p.variadic); i++ {
					if m.strippedObjs[p.obj] && m.addStripped(s.ops[i]) {
						changed = true
					}
					if m.touchesStripped(s.ops[i]) && !m.strippedParams[s.callee][p.pos] {
						if m.strippedParams[s.callee] == nil {
							m.strippedParams[s.callee] = map[int]bool{}
						}
						m.strippedParams[s.callee][p.pos] = true
						m.strippedObjs[p.obj] = true
						changed = true
					}
				}
			}
			applied := false
			if s.callee != "StripPrefix" {
				for n := range s.fun {
					applied = applied || stripMW[n]
				}
			}
			if applied { // `strip("/api")(h)`: the arguments of an application of a strip middleware
				for _, o := range s.ops {
					if m.addStripped(o) {
						changed = true
					}
				}
			}
			if sel, ok := s.call.Fun.(*ast.SelectorExpr); ok && (sel.Sel.Name == "Use" || sel.Sel.Name == "With") {
				for _, o := range s.ops {
					for n := range o.names {
						if stripMW[n] {
							if s.recv == nil {
								s.recv = newOperands()
								collectOperands(s.file, sel.X, s.recv, 0)
							}
							if m.addStripped(s.recv) {
								changed = true
							}
						}
					}
				}
			}
		}
		if !changed {
			break
		}
	}
	m.strippedNames = closeOverReturns(m.strippedNames, returns)
	return m, mountedNames
}

// closeOverReturns — names plus, until nothing changes, the names that the results of
// each named function are made of.
func closeOverReturns(names map[string]bool, returns map[string]map[string]bool) map[string]bool {
	out := make(map[string]bool, len(names))
	for n := range names {
		out[n] = true
	}
	for changed := true; changed; {
		changed = false
		for fn, produced := range returns {
			if !out[fn] {
				continue
			}
			for n := range produced {
				if !out[n] {
					out[n], changed = true, true
				}
			}
		}
	}
	return out
}
