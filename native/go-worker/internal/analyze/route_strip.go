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
	runObj    struct{ o *ast.Object }
)

type stripSolver struct {
	m          *mountIndex
	params     map[fnKey][]paramAt
	stripMW    map[fnKey]bool
	producedBy map[fnKey][]fnKey // name → the functions whose results are made of it
	litByObj   map[*ast.Object][]fnKey
	// interest — the sites that read an operand fact (a stripped name, variable, package
	// variable, selector, or a strip middleware among the names of an argument). Only the
	// sites whose arguments can matter register here (see register).
	interest map[any][]*callSite
	queue    []*callSite
	// A function's parameters are not scanned at every call (a method name that many
	// packages reuse would make that quadratic): the parameters that are stripped or served
	// are listed once per function, and the sites that call it are woken when one is added.
	paramOf      map[*ast.Object]fnKey
	byCallee     map[fnKey][]*callSite
	byEnc        map[fnKey][]*callSite // the calls inside a declared function
	byFun        map[fnKey][]*callSite // the calls of a local function value, by what made it
	strippedList map[fnKey][]paramAt
	servedList   map[fnKey][]paramAt
	runList      map[fnKey][]paramAt
	listed       map[any]bool
	caps         map[fnKey]*capInfo
}

// capInfo — the argument positions of a declared function that may hold a router or a
// handler (paramAt.capable).
type capInfo struct {
	at           []bool
	variadicFrom int // -1: no variadic parameter that may hold one
}

func solveStrip(m *mountIndex, sites []*callSite, params map[fnKey][]paramAt, returns map[fnKey]map[fnKey]bool, litParams []litParam) {
	sv := &stripSolver{
		m: m, params: params, stripMW: map[fnKey]bool{},
		producedBy: map[fnKey][]fnKey{}, litByObj: map[*ast.Object][]fnKey{}, interest: map[any][]*callSite{},
		paramOf: map[*ast.Object]fnKey{}, byCallee: map[fnKey][]*callSite{}, byEnc: map[fnKey][]*callSite{}, byFun: map[fnKey][]*callSite{},
		strippedList: map[fnKey][]paramAt{}, servedList: map[fnKey][]paramAt{}, runList: map[fnKey][]paramAt{}, listed: map[any]bool{},
	}
	sv.caps = make(map[fnKey]*capInfo, len(params))
	for fn, ps := range params {
		ci := &capInfo{variadicFrom: -1}
		for _, p := range ps {
			sv.paramOf[p.obj] = fn
			for len(ci.at) <= p.pos {
				ci.at = append(ci.at, false)
			}
			if p.capable {
				ci.at[p.pos] = true
				if p.variadic && (ci.variadicFrom < 0 || p.pos < ci.variadicFrom) {
					ci.variadicFrom = p.pos
				}
			}
		}
		sv.caps[fn] = ci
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
		sv.register(s)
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

func (sv *stripSolver) enqueueAll(list []*callSite) {
	for _, s := range list {
		sv.enqueue(s)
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
			sv.enqueueAll(sv.byCallee[fn])
		}
		if sv.m.servedObjs[obj] && !sv.listed[servedObj{obj}] {
			sv.listed[servedObj{obj}] = true
			sv.servedList[fn] = append(sv.servedList[fn], p)
			sv.enqueueAll(sv.byCallee[fn])
		}
		if sv.m.runObjs[obj] && !sv.listed[runObj{obj}] {
			sv.listed[runObj{obj}] = true
			sv.runList[fn] = append(sv.runList[fn], p)
			sv.enqueueAll(sv.byCallee[fn])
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
	case runObj:
		sv.listParam(k.o)
	case fnKey:
		sv.enqueueAll(sv.byEnc[k]) // a function whose result is stripped: the calls inside it
	case mwFact:
		if fnKey(k) != stripPrefixKey { // a strip middleware: the calls of it, and of values made by it
			sv.enqueueAll(sv.byCallee[fnKey(k)])
			sv.enqueueAll(sv.byFun[fnKey(k)])
		}
	}
	sv.enqueueAll(sv.interest[key])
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

// capableArg — argument i of a call of fn may be a router or a handler: the declared
// parameter there may hold one, or fn is not a declared function of the analysed set.
func (sv *stripSolver) capableArg(fn fnKey, i int) bool {
	ci, declared := sv.caps[fn]
	if !declared {
		return true
	}
	return (i < len(ci.at) && ci.at[i]) || (ci.variadicFrom >= 0 && i >= ci.variadicFrom)
}

// opsOf — the operands of argument i of the site, read on first use.
func (sv *stripSolver) opsOf(s *callSite, i int) *operands {
	if s.ops == nil {
		s.ops = make([]*operands, len(s.call.Args))
	}
	if s.ops[i] == nil {
		s.ops[i] = newOperands()
		if _, isLit := s.call.Args[i].(*ast.FuncLit); !isLit {
			collectOperands(s.file, s.call.Args[i], s.ops[i], 0)
		}
	}
	return s.ops[i]
}

// applied — the callee of the site is made of a strip middleware (`strip("/api")(h)`, or a
// local function value that one produced).
func (sv *stripSolver) applied(s *callSite) bool {
	if s.callee == stripPrefixKey {
		return false
	}
	if s.fun == nil {
		return sv.stripMW[s.callee]
	}
	for n := range s.fun {
		if sv.stripMW[n] {
			return true
		}
	}
	return false
}

func (sv *stripSolver) watch(key any, s *callSite) { sv.interest[key] = append(sv.interest[key], s) }

// register files the site under what can wake it, and reads its arguments only when they can
// matter: the callee has a parameter that may hold a router or handler at that position (a
// stripped argument strips the parameter), or the call is `x.Use(...)` / `x.With(...)` (a
// strip middleware among the arguments strips x). The arguments of any other call are read
// when a fact asks for them (a stripped function that holds the call, a callee that hands a
// parameter to StripPrefix or to a server, a strip middleware applied).
func (sv *stripSolver) register(s *callSite) {
	m := sv.m
	sv.byCallee[s.callee] = append(sv.byCallee[s.callee], s)
	if s.hasEnc {
		sv.byEnc[s.enc] = append(sv.byEnc[s.enc], s)
	}
	if id, ok := s.call.Fun.(*ast.Ident); ok && s.file.boundLocally(id) {
		s.fun = calleeNames(s.file, s.call) // a call of a local function value: what produced it
		for n := range s.fun {
			if n != s.callee {
				sv.byFun[n] = append(sv.byFun[n], s)
			}
		}
	}
	wake := (s.hasEnc && m.strippedNames[s.enc]) || len(sv.strippedList[s.callee]) > 0 || len(sv.servedList[s.callee]) > 0 || len(sv.runList[s.callee]) > 0
	wake = wake || sv.applied(s)
	var hot []int
	for _, p := range sv.params[s.callee] {
		if p.capable {
			for i := p.pos; i < len(s.call.Args) && (i == p.pos || p.variadic); i++ {
				hot = append(hot, i)
			}
		}
	}
	useWith := false
	if sel, ok := s.call.Fun.(*ast.SelectorExpr); ok && (sel.Sel.Name == "Use" || sel.Sel.Name == "With") {
		useWith = true
		for i := range s.call.Args {
			hot = append(hot, i)
		}
	}
	for _, i := range hot {
		o := sv.opsOf(s, i)
		if s.hotArgs == nil {
			s.hotArgs = map[int]bool{}
		}
		if s.hotArgs[i] {
			continue
		}
		s.hotArgs[i] = true
		for n := range o.names {
			sv.watch(n, s)
			if useWith {
				sv.watch(mwFact(n), s)
				wake = wake || sv.stripMW[n]
			}
		}
		for n := range o.objs {
			sv.watch(n, s)
		}
		for n := range o.pkgs {
			sv.watch(n, s)
		}
		for n := range o.sels {
			sv.watch(selFact(n), s)
		}
		wake = wake || m.touchesStripped(o)
	}
	if wake {
		sv.enqueue(s)
	}
}

// stripArg strips the operands of argument i of the site (once).
func (sv *stripSolver) stripArg(s *callSite, i int) {
	if s.stripDone == nil {
		s.stripDone = make([]bool, len(s.call.Args))
	}
	if !s.stripDone[i] {
		s.stripDone[i] = true
		sv.m.addStripped(sv.opsOf(s, i))
	}
}

// servedOperands — the result-only operands of argument i of the site (once).
func (sv *stripSolver) servedOperands(s *callSite, i int) *operands {
	if s.sops == nil {
		s.sops = make([]*operands, len(s.call.Args))
	}
	if s.sops[i] == nil {
		s.sops[i] = newOperands()
		s.sops[i].resultOnly = true
		if _, isLit := s.call.Args[i].(*ast.FuncLit); !isLit {
			collectOperands(s.file, s.call.Args[i], s.sops[i], 0)
		}
	}
	return s.sops[i]
}

func (sv *stripSolver) process(s *callSite) {
	m := sv.m
	args := s.call.Args
	if s.hasEnc && m.strippedNames[s.enc] {
		// A function whose result is served below a stripped prefix: what it passes on to a
		// call (a router handed to a registration helper) is served there too.
		for i := range args {
			if sv.capableArg(s.callee, i) {
				sv.stripArg(s, i)
			}
		}
	}
	for _, p := range sv.strippedList[s.callee] { // the callee passes this parameter to StripPrefix
		for i := p.pos; i < len(args) && (i == p.pos || p.variadic); i++ {
			sv.stripArg(s, i)
		}
	}
	for _, p := range sv.servedList[s.callee] { // the callee hands this parameter to a server
		for i := p.pos; i < len(args) && (i == p.pos || p.variadic); i++ {
			m.addServed(sv.servedOperands(s, i))
		}
	}
	for _, p := range sv.runList[s.callee] { // the callee runs this parameter (a gin engine, an echo instance)
		for i := p.pos; i < len(args) && (i == p.pos || p.variadic); i++ {
			o := newOperands()
			o.resultOnly, o.noArgs = true, true
			if _, isLit := s.call.Args[i].(*ast.FuncLit); !isLit {
				collectOperands(s.file, s.call.Args[i], o, 0)
			}
			m.addRun(o)
		}
	}
	for i := range s.hotArgs { // a stripped router is passed: the callee's parameter there is stripped
		if (s.markDone != nil && s.markDone[i]) || !m.touchesStripped(sv.opsOf(s, i)) {
			continue
		}
		if s.markDone == nil {
			s.markDone = make([]bool, len(args))
		}
		s.markDone[i] = true
		for _, p := range sv.params[s.callee] {
			if p.capable && (p.pos == i || (p.variadic && i >= p.pos)) && !m.strippedParams[s.callee][p.pos] {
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
	if sv.applied(s) { // `strip("/api")(h)`: the arguments of an application of a strip middleware
		for i := range args {
			sv.stripArg(s, i)
		}
	}
	if sel, ok := s.call.Fun.(*ast.SelectorExpr); ok && (sel.Sel.Name == "Use" || sel.Sel.Name == "With") {
		for i := range args {
			for n := range sv.opsOf(s, i).names {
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
