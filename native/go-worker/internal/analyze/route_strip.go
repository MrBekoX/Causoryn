// route_strip.go — the propagation of the StripPrefix set (and of the served set through
// helper parameters) over the call sites, as a worklist run to a fixed point.
//
// A function that passes a parameter on to StripPrefix strips the argument at that
// position of each of its calls; a function that receives a stripped router at a position
// strips its own parameter there. A function whose literal takes a handler and passes it
// to StripPrefix is a strip middleware: what it is applied to (a call of its result, or
// the receiver of Use/With that takes it) is stripped. A function whose parameter reaches
// a server (`Handler:`, ListenAndServe) serves the argument at that position.
//
// A site is revisited only when a fact it reads changed: a stripped or served name,
// variable, package variable or selector among its arguments, the stripped parameter of
// its callee, a strip middleware among the names of its callee.
package analyze

import "go/ast"

// Fact keys of the worklist (the key of a stripped name is the fnKey itself).
type (
	mwFact    fnKey  // the function is a strip middleware
	selFact   string // a `pkg.Name` selector is stripped
	servedObj struct{ o *ast.Object }
)

type stripSolver struct {
	m          *mountIndex
	params     map[fnKey][]paramAt
	stripMW    map[fnKey]bool
	producedBy map[fnKey][]fnKey // name → the functions whose results are made of it
	litByObj   map[*ast.Object][]fnKey
	interest   map[any][]*callSite
	queue      []*callSite
	// A function's parameters are not scanned at every call (a method name that many
	// packages reuse would make that quadratic): the parameters that are stripped or served
	// are listed once per function, and the sites that call it are woken when one is added.
	paramOf      map[*ast.Object]fnKey
	byCallee     map[fnKey][]*callSite
	strippedList map[fnKey][]paramAt
	servedList   map[fnKey][]paramAt
	listed       map[any]bool
}

func solveStrip(m *mountIndex, sites []*callSite, params map[fnKey][]paramAt, returns map[fnKey]map[fnKey]bool, litParams []litParam) {
	sv := &stripSolver{
		m: m, params: params, stripMW: map[fnKey]bool{},
		producedBy: map[fnKey][]fnKey{}, litByObj: map[*ast.Object][]fnKey{}, interest: map[any][]*callSite{},
		paramOf: map[*ast.Object]fnKey{}, byCallee: map[fnKey][]*callSite{},
		strippedList: map[fnKey][]paramAt{}, servedList: map[fnKey][]paramAt{}, listed: map[any]bool{},
	}
	for fn, ps := range params {
		for _, p := range ps {
			sv.paramOf[p.obj] = fn
		}
	}
	for fn, produced := range returns {
		for n := range produced {
			sv.producedBy[n] = append(sv.producedBy[n], fn)
		}
	}
	for _, lp := range litParams {
		sv.litByObj[lp.obj] = append(sv.litByObj[lp.obj], lp.fn)
	}
	m.notify = sv.wake
	defer func() { m.notify = nil }()
	for _, lp := range litParams {
		if m.strippedObjs[lp.obj] {
			sv.setMW(lp.fn)
		}
	}
	sv.setMW(stripPrefixKey)
	for obj := range sv.paramOf {
		sv.listParam(obj)
	}
	for _, s := range sites {
		sv.init(s)
		sv.byCallee[s.callee] = append(sv.byCallee[s.callee], s)
		sv.enqueue(s)
	}
	for len(sv.queue) > 0 {
		s := sv.queue[len(sv.queue)-1]
		sv.queue = sv.queue[:len(sv.queue)-1]
		s.queued = false
		sv.process(s)
	}
}

func (sv *stripSolver) enqueue(s *callSite) {
	if !s.queued {
		s.queued = true
		sv.queue = append(sv.queue, s)
	}
}

// listParam records that the parameter obj (if it is one) is stripped or served now, and
// wakes the calls of its function.
func (sv *stripSolver) listParam(obj *ast.Object) {
	fn, ok := sv.paramOf[obj]
	if !ok {
		return
	}
	for _, p := range sv.params[fn] {
		if p.obj != obj {
			continue
		}
		if sv.m.strippedObjs[obj] && !sv.listed[obj] {
			sv.listed[obj] = true
			sv.strippedList[fn] = append(sv.strippedList[fn], p)
			for _, s := range sv.byCallee[fn] {
				sv.enqueue(s)
			}
		}
		if sv.m.servedObjs[obj] && !sv.listed[servedObj{obj}] {
			sv.listed[servedObj{obj}] = true
			sv.servedList[fn] = append(sv.servedList[fn], p)
			for _, s := range sv.byCallee[fn] {
				sv.enqueue(s)
			}
		}
	}
}

func (sv *stripSolver) wake(key any) {
	switch k := key.(type) {
	case *ast.Object:
		for _, fn := range sv.litByObj[k] {
			sv.setMW(fn)
		}
		sv.listParam(k)
	case servedObj:
		sv.listParam(k.o)
	}
	for _, s := range sv.interest[key] {
		sv.enqueue(s)
	}
}

func (sv *stripSolver) setMW(k fnKey) {
	if sv.stripMW[k] {
		return
	}
	sv.stripMW[k] = true
	sv.wake(mwFact(k))
	for _, fn := range sv.producedBy[k] { // a function that returns a strip middleware is one
		sv.setMW(fn)
	}
}

// init reads the operands of the site once and registers what it depends on.
func (sv *stripSolver) init(s *callSite) {
	args := s.call.Args
	s.ops = make([]*operands, len(args))
	for i, arg := range args {
		s.ops[i] = newOperands()
		if _, isLit := arg.(*ast.FuncLit); !isLit {
			collectOperands(s.file, arg, s.ops[i], 0)
		}
	}
	s.stripDone, s.markDone = make([]bool, len(args)), make([]bool, len(args))
	s.fun = calleeNames(s.file, s.call)
	watch := func(key any) { sv.interest[key] = append(sv.interest[key], s) }
	for _, o := range s.ops {
		for n := range o.names {
			watch(n)
		}
		for n := range o.objs {
			watch(n)
		}
		for n := range o.pkgs {
			watch(n)
		}
		for n := range o.sels {
			watch(selFact(n))
		}
	}
	for n := range s.fun {
		watch(mwFact(n))
	}
	if s.hasEnc {
		watch(s.enc)
	}
	if sel, ok := s.call.Fun.(*ast.SelectorExpr); ok && (sel.Sel.Name == "Use" || sel.Sel.Name == "With") {
		for _, o := range s.ops {
			for n := range o.names {
				watch(mwFact(n))
			}
		}
	}
}

// stripArg strips the operands of argument i of the site (once).
func (sv *stripSolver) stripArg(s *callSite, i int) {
	if !s.stripDone[i] {
		s.stripDone[i] = true
		sv.m.addStripped(s.ops[i])
	}
}

func (sv *stripSolver) process(s *callSite) {
	m := sv.m
	args := s.call.Args
	if s.hasEnc && m.strippedNames[s.enc] {
		// A function whose result is served below a stripped prefix: what it passes on to a
		// call (a router handed to a registration helper) is served there too.
		for i := range s.ops {
			sv.stripArg(s, i)
		}
	}
	for _, p := range sv.strippedList[s.callee] { // the callee passes this parameter to StripPrefix
		for i := p.pos; i < len(args) && (i == p.pos || p.variadic); i++ {
			sv.stripArg(s, i)
		}
	}
	for _, p := range sv.servedList[s.callee] { // the callee hands this parameter to a server
		for i := p.pos; i < len(args) && (i == p.pos || p.variadic); i++ {
			if s.sops == nil {
				s.sops = make([]*operands, len(args))
			}
			if s.sops[i] == nil {
				s.sops[i] = newOperands()
				s.sops[i].resultOnly = true
				if _, isLit := args[i].(*ast.FuncLit); !isLit {
					collectOperands(s.file, args[i], s.sops[i], 0)
				}
			}
			m.addServed(s.sops[i])
		}
	}
	for i := range args { // a stripped router is passed: the callee's parameter there is stripped
		if s.markDone[i] || !m.touchesStripped(s.ops[i]) {
			continue
		}
		s.markDone[i] = true
		for _, p := range sv.params[s.callee] {
			if (p.pos == i || (p.variadic && i >= p.pos)) && !m.strippedParams[s.callee][p.pos] {
				if m.strippedParams[s.callee] == nil {
					m.strippedParams[s.callee] = map[int]bool{}
				}
				m.strippedParams[s.callee][p.pos] = true
				if !m.strippedObjs[p.obj] {
					m.strippedObjs[p.obj] = true
					m.emit(p.obj)
				}
			}
		}
	}
	applied := false
	if s.callee != stripPrefixKey {
		for n := range s.fun {
			applied = applied || sv.stripMW[n]
		}
	}
	if applied { // `strip("/api")(h)`: the arguments of an application of a strip middleware
		for i := range s.ops {
			sv.stripArg(s, i)
		}
	}
	if sel, ok := s.call.Fun.(*ast.SelectorExpr); ok && (sel.Sel.Name == "Use" || sel.Sel.Name == "With") {
		for _, o := range s.ops {
			for n := range o.names {
				if sv.stripMW[n] {
					if s.recv == nil {
						s.recv = newOperands()
						collectOperands(s.file, sel.X, s.recv, 0)
					}
					m.addStripped(s.recv)
				}
			}
		}
	}
}
