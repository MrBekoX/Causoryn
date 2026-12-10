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
	names map[fnKey]bool       // functions called (their results flow into the expression)
	objs  map[*ast.Object]bool // local variables read
	pkgs  map[pkgName]bool     // package-level names (also those of a package that a selector names)
	sels  map[string]bool      // `pkg.Name` selectors of an imported package
	// resultOnly — read only what the value itself is made of: not the receiver of a
	// method call, not the elements of a composite literal (the served set).
	resultOnly bool
	// noArgs — do not read the arguments of a call (the receiver of a gin Run / echo Start:
	// the value the method is called on, not what its constructor was given).
	noArgs bool
	// ctorNoArgs — do not read the arguments of a call of an in-house constructor (a function of
	// the analysed set that returns a pointer to a named type or only composite literals; see
	// isConstructor): what it stores, it does not serve.
	ctorNoArgs bool
}

// newOperands — an empty set; the maps are allocated by the first fact (most arguments are
// literals or plain names that read nothing).
func newOperands() *operands { return &operands{} }

func (o *operands) addName(k fnKey) {
	if o.names == nil {
		o.names = map[fnKey]bool{}
	}
	o.names[k] = true
}

func (o *operands) addObj(k *ast.Object) {
	if o.objs == nil {
		o.objs = map[*ast.Object]bool{}
	}
	o.objs[k] = true
}

func (o *operands) addPkg(k pkgName) {
	if o.pkgs == nil {
		o.pkgs = map[pkgName]bool{}
	}
	o.pkgs[k] = true
}

func (o *operands) addSel(k string) {
	if o.sels == nil {
		o.sels = map[string]bool{}
	}
	o.sels[k] = true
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
		if out.resultOnly {
			return
		}
		for _, elt := range v.Elts {
			collectOperands(f, elt, out, depth+1)
		}
	case *ast.CallExpr:
		switch fn := v.Fun.(type) {
		case *ast.Ident:
			key, _ := f.callKey(v)
			out.addName(key)
		case *ast.SelectorExpr:
			key, _ := f.callKey(v)
			if id, ok := fn.X.(*ast.Ident); !ok || !f.isImportName(id) {
				if !out.resultOnly || !libraryValue(f, fn.X, 0) {
					out.addName(key) // a method of a library value (cors.New(o).Handler(r)) is none of ours
				}
				if !out.resultOnly {
					collectOperands(f, fn.X, out, depth+1)
				}
			} else if frameworkOf(f.imports[id.Name].importPath) == "" || fn.Sel.Name == "StripPrefix" {
				out.addName(key) // a function of another package (of the module, or a library)
			} // else: a constructor or adapter of a claimed framework (chi.NewRouter, http.HandlerFunc)
		default:
			collectOperands(f, v.Fun, out, depth+1)
		}
		if !out.noArgs && !(out.ctorNoArgs && f.structCtor(v)) {
			for _, arg := range v.Args {
				collectOperands(f, arg, out, depth+1)
			}
		}
	case *ast.Ident:
		if v.Name == "_" || v.Name == "nil" {
			return
		}
		if !f.boundLocally(v) {
			// A package-level variable: what its initialisers and assignments read flows
			// into the expression too, wherever in the package they are.
			if f.tr != nil {
				f.tr.followPkgVar(f.pkgKey, v.Name, out, depth)
			} else {
				out.addPkg(pkgName{pk: f.pkgKey, name: v.Name})
			}
			return
		}
		if v.Obj == nil || out.objs[v.Obj] {
			return
		}
		out.addObj(v.Obj)
		if f.tr != nil {
			for _, rhs := range f.tr.localAssigns[v.Obj] {
				collectOperands(f, rhs, out, depth+1)
			}
		}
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
			out.addSel(v.Sel.Name)
			if f.tr != nil {
				f.tr.followSelector(f.imports[id.Name], v.Sel.Name, out, depth)
			}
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
// named function, a package-level variable whose initialisers can be, an imported
// package's variable, a literal, a local variable made from such values. A parameter, a
// struct field, a map or slice element, a range variable, a call of a function literal or
// of a function value, or any other expression is not.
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
	case *ast.FuncLit, *ast.BasicLit:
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
			if f.boundLocally(fn) {
				return false // a call of a function value (a parameter, a local closure)
			}
			if f.dotAnalysed && !f.declaresName(fn) {
				return false // a function of a dot-imported package: not read
			}
		case *ast.SelectorExpr:
			if id, ok := fn.X.(*ast.Ident); !ok || !f.isImportName(id) {
				if !traceable(f, fn.X, depth+1) {
					return false
				}
			}
		default:
			if _, isLit := ast.Unparen(v.Fun).(*ast.FuncLit); isLit || !traceable(f, v.Fun, depth+1) {
				return false // a call of a function literal reads what the literal returns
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
			return f.tr == nil || f.tr.pkgNameTraceable(f.pkgKey, v.Name, depth) // a package-level variable or function
		}
		if f.tr != nil {
			for _, rhs := range f.tr.localAssigns[v.Obj] {
				if !traceable(f, rhs, depth+1) {
					return false
				}
			}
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
		if !ok || !f.isImportName(id) {
			return false
		}
		return f.tr == nil || f.tr.selectorTraceable(f.imports[id.Name], v.Sel.Name, depth)
	}
	return false
}

// calleeNames — the names the callee expression of call is made of: the function named,
// or the functions that produced the value that is called (`strip("/x")(h)`, `s(h)` with
// `s := strip("/x")`).
func calleeNames(f *fileCtx, call *ast.CallExpr) map[fnKey]bool {
	out := map[fnKey]bool{}
	switch fn := call.Fun.(type) {
	case *ast.Ident:
		key, _ := f.callKey(call)
		out[key] = true
		if f.boundLocally(fn) {
			o := newOperands()
			collectOperands(f, fn, o, 0)
			for n := range o.names {
				out[n] = true
			}
		}
	case *ast.SelectorExpr:
		key, _ := f.callKey(call)
		out[key] = true
	default:
		o := newOperands()
		collectOperands(f, call.Fun, o, 0)
		for n := range o.names {
			out[n] = true
		}
	}
	return out
}

// universeNames — the predeclared functions and types that a call may name.
var universeNames = map[string]bool{
	"append": true, "cap": true, "clear": true, "close": true, "complex": true, "copy": true, "delete": true,
	"imag": true, "len": true, "make": true, "max": true, "min": true, "new": true, "panic": true, "print": true,
	"println": true, "real": true, "recover": true, "any": true, "bool": true, "byte": true, "error": true,
	"float32": true, "float64": true, "int": true, "int8": true, "int16": true, "int32": true, "int64": true,
	"rune": true, "string": true, "uint": true, "uint8": true, "uint16": true, "uint32": true, "uint64": true,
	"uintptr": true,
}

// declaresName — the identifier of a call names a predeclared name or a declaration of the
// file's own package (a function, a package variable, or a declaration of this file). In a
// file that dot-imports a package of the analysed set, any other name may be that package's.
func (f *fileCtx) declaresName(id *ast.Ident) bool {
	if universeNames[id.Name] {
		return true
	}
	if f.f != nil && f.f.Scope != nil && f.f.Scope.Lookup(id.Name) != nil {
		return true
	}
	if f.tr == nil || f.tr.actx == nil {
		return false
	}
	return len(f.tr.actx.pkgFuncs[f.pkgKey][id.Name]) > 0 || len(f.tr.vars[f.pkgKey][id.Name]) > 0
}

// notRouterTypes — selector types (`pkg.Name`) that no router or handler value has.
var notRouterTypes = map[string]bool{
	"context.Context": true, "time.Duration": true, "time.Time": true, "reflect.Value": true, "reflect.Type": true,
	"testing.T": true, "testing.B": true, "testing.F": true, "testing.M": true, "testing.TB": true,
	"io.Reader": true, "io.Writer": true, "io.Closer": true, "io.ReadCloser": true, "io.WriteCloser": true, "io.ReadWriter": true,
	"http.ResponseWriter": true, "http.Request": true, "http.Header": true, "http.Cookie": true, "http.Client": true,
	"bytes.Buffer": true, "strings.Builder": true, "strings.Reader": true, "regexp.Regexp": true, "os.File": true,
	"url.URL": true, "url.Values": true, "sync.Mutex": true, "sync.RWMutex": true, "sync.WaitGroup": true, "sync.Once": true,
	"big.Int": true, "slog.Logger": true, "log.Logger": true, "template.Template": true,
}

// mayHoldRouter — whether a parameter of the declared type could receive a router or a
// handler: false for the scalar types, strings, errors, and slices, arrays, maps and
// pointers of them, and for the library types above. Any other type (an interface, a
// function type, a type of the analysed set, a type of another package) may.
func mayHoldRouter(t ast.Expr) bool {
	switch v := t.(type) {
	case *ast.Ident:
		switch v.Name {
		case "bool", "string", "byte", "rune", "error", "uintptr", "int", "int8", "int16", "int32", "int64",
			"uint", "uint8", "uint16", "uint32", "uint64", "float32", "float64", "complex64", "complex128":
			return false
		}
	case *ast.StarExpr:
		return mayHoldRouter(v.X)
	case *ast.ParenExpr:
		return mayHoldRouter(v.X)
	case *ast.Ellipsis:
		return mayHoldRouter(v.Elt)
	case *ast.ArrayType:
		return mayHoldRouter(v.Elt)
	case *ast.MapType:
		return mayHoldRouter(v.Key) || mayHoldRouter(v.Value)
	case *ast.SelectorExpr:
		if pkg, ok := v.X.(*ast.Ident); ok && notRouterTypes[pkg.Name+"."+v.Sel.Name] {
			return false
		}
	}
	return true
}

// libraryValue — e is a value that a package outside the module set makes: a call or a
// variable of an import that no go.mod of the request resolves (`cors.New(o)`,
// `middleware.NewCompressor(5)`), a call chain on one, a call of a dot-imported library, a
// variable (local, package level, parameter, struct field of a type of this file) that is
// initialised from one or declared with a library type, or a call of a function of the
// package that returns one. A method of such a value is no method of ours.
func libraryValue(f *fileCtx, e ast.Expr, depth int) bool {
	if depth > maxOperandDepth {
		return false
	}
	switch v := ast.Unparen(e).(type) {
	case *ast.CallExpr:
		switch fn := v.Fun.(type) {
		case *ast.SelectorExpr:
			if id, ok := fn.X.(*ast.Ident); !ok || !f.isImportName(id) {
				if f.libraryMethodResult(fn.Sel.Name) {
					return true // `s.compressor().Handler(r)`: every method of that name returns a library type
				}
				if t := f.fieldType(fn); t != nil && f.libraryFuncType(t) {
					return true // a function field that returns a library value
				}
			}
			return libraryValue(f, fn, depth+1)
		case *ast.Ident:
			if f.dotLibrary && !f.dotAnalysed && !f.declaresName(fn) {
				return true // `NewCompressor(5)` of a dot-imported library
			}
			return f.libraryResult(fn.Name) || f.libraryFuncValue(fn)
		}
	case *ast.SelectorExpr:
		if id, ok := v.X.(*ast.Ident); ok && f.isImportName(id) {
			return !f.imports[id.Name].modMatched
		}
		if t := f.fieldType(v); t != nil && f.foreignType(t) {
			return true
		}
		return libraryValue(f, v.X, depth+1)
	case *ast.Ident:
		if v.Obj == nil {
			return false
		}
		if !f.boundLocally(v) { // a package-level variable
			return f.libraryPkgVar(v.Name, depth)
		}
		switch d := v.Obj.Decl.(type) {
		case *ast.AssignStmt:
			if len(d.Lhs) == len(d.Rhs) {
				for i, lhs := range d.Lhs {
					if id, ok := lhs.(*ast.Ident); ok && id.Obj == v.Obj {
						return libraryValue(f, d.Rhs[i], depth+1)
					}
				}
			}
		case *ast.ValueSpec:
			if d.Type != nil {
				return libraryType(f, d.Type)
			}
			for i, n := range d.Names {
				if n.Obj == v.Obj && len(d.Names) == len(d.Values) {
					return libraryValue(f, d.Values[i], depth+1)
				}
			}
		case *ast.Field:
			return f.foreignType(d.Type)
		}
	}
	return false
}

// libraryType — the type expression t names (a pointer to) a type of an import that no
// go.mod of the request resolves.
func libraryType(f *fileCtx, t ast.Expr) bool {
	for {
		switch v := t.(type) {
		case *ast.StarExpr:
			t = v.X
			continue
		case *ast.ParenExpr:
			t = v.X
			continue
		case *ast.SelectorExpr:
			id, ok := v.X.(*ast.Ident)
			return ok && f.isImportName(id) && !f.imports[id.Name].modMatched
		}
		return false
	}
}

// fieldType — the declared type of the struct field that the selector x.f reads, when x is a
// parameter or receiver whose type is a struct declared in this file; nil otherwise.
func (f *fileCtx) fieldType(sel *ast.SelectorExpr) ast.Expr {
	id, ok := sel.X.(*ast.Ident)
	if !ok || id.Obj == nil || f.f == nil || f.f.Scope == nil {
		return nil
	}
	fld, ok := id.Obj.Decl.(*ast.Field)
	if !ok {
		return nil
	}
	t := fld.Type
	if star, ok := t.(*ast.StarExpr); ok {
		t = star.X
	}
	tid, ok := t.(*ast.Ident)
	if !ok {
		return nil
	}
	obj := f.f.Scope.Lookup(tid.Name)
	if obj == nil {
		return nil
	}
	ts, ok := obj.Decl.(*ast.TypeSpec)
	if !ok {
		return nil
	}
	st, ok := ts.Type.(*ast.StructType)
	if !ok || st.Fields == nil {
		return nil
	}
	for _, field := range st.Fields.List {
		for _, n := range field.Names {
			if n.Name == sel.Sel.Name {
				return field.Type
			}
		}
	}
	return nil
}

// libraryPkgVar — every declaration of the package-level variable name in the package has a
// value that is a library value.
func (f *fileCtx) libraryPkgVar(name string, depth int) bool {
	if f.tr == nil {
		return false
	}
	decls := f.tr.vars[f.pkgKey][name]
	if len(decls) == 0 {
		return false
	}
	for _, d := range decls {
		if d.expr == nil || !libraryValue(d.file, d.expr, depth+1) {
			return false
		}
	}
	return true
}

// libraryResult — every function of the package called name returns a single library type.
func (f *fileCtx) libraryResult(name string) bool {
	if f.tr == nil || f.tr.actx == nil {
		return false
	}
	fns := f.tr.actx.pkgFuncs[f.pkgKey][name]
	if len(fns) == 0 {
		return false
	}
	for _, fi := range fns {
		res := fi.decl.Type.Results
		if fi.recv != "" || res == nil || len(res.List) != 1 || len(res.List[0].Names) > 1 || !libraryType(fi.file, res.List[0].Type) {
			return false
		}
	}
	return true
}
