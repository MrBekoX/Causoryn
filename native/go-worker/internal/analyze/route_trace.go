// route_trace.go — the package-wide facts the name based trace (route_operands.go) reads:
// the identity of a function, the package-level variables with their initialisers and
// later assignments, and what a local variable is assigned.
package analyze

import (
	"go/ast"
	"go/token"
)

// fnKey — a function (or method) of the analysed set, or of a library. A function is
// identified by the directory of its package and its name; a method by its name alone (the
// receiver type is not resolved), apart from the functions. A library function has the
// directory "ext:<import path>".
type fnKey struct {
	dir    string
	name   string
	method bool
}

// stripPrefixKey — every function or method called StripPrefix.
var stripPrefixKey = fnKey{name: "StripPrefix"}

// importDirOf — the directory key of the package an import names.
func importDirOf(imp importSpec) string {
	if imp.modMatched {
		return imp.modDir
	}
	return "ext:" + imp.importPath
}

// declKey — the key of a declared function or method.
func declKey(fi *funcInfo) fnKey {
	if fi.recv != "" {
		return fnKey{name: fi.name, method: true}
	}
	return fnKey{dir: fi.pkgKey.dir, name: fi.name}
}

// callKey — the function a call names: a function of the file's package, of an imported
// package, or a method (any selector call on another value). false when the callee is not
// a name (a call of a call, of a literal, of an index expression).
func (f *fileCtx) callKey(call *ast.CallExpr) (fnKey, bool) {
	switch fn := call.Fun.(type) {
	case *ast.Ident:
		if fn.Name == "StripPrefix" {
			return stripPrefixKey, true
		}
		return fnKey{dir: f.pkgKey.dir, name: fn.Name}, true
	case *ast.SelectorExpr:
		if fn.Sel.Name == "StripPrefix" {
			return stripPrefixKey, true
		}
		if id, ok := fn.X.(*ast.Ident); ok && f.isImportName(id) {
			return fnKey{dir: importDirOf(f.imports[id.Name]), name: fn.Sel.Name}, true
		}
		return fnKey{name: fn.Sel.Name, method: true}, true
	}
	return fnKey{}, false
}

// varDecl — one initialiser (or assignment) of a package-level variable. expr is nil when
// there is no value to read (a declaration without value, an assignment from nothing).
type varDecl struct {
	file *fileCtx
	expr ast.Expr
}

// tracer — the package-wide index of the trace. go/parser resolves identifiers per file, so
// a package-level variable that another file declares is found here by (package, name).
type tracer struct {
	actx *analysisContext
	// vars — the package-level `var` declarations; pkgAssigns — `name = expr` statements
	// of an identifier that is not a local one; localAssigns — the assignments to a local
	// variable after its declaration.
	vars         map[pkgKey]map[string][]varDecl
	pkgAssigns   map[pkgKey]map[string][]varDecl
	localAssigns map[*ast.Object][]ast.Expr
}

func buildTracer(actx *analysisContext, files []*fileCtx) *tracer {
	t := &tracer{
		actx:         actx,
		vars:         map[pkgKey]map[string][]varDecl{},
		pkgAssigns:   map[pkgKey]map[string][]varDecl{},
		localAssigns: map[*ast.Object][]ast.Expr{},
	}
	add := func(m map[pkgKey]map[string][]varDecl, pk pkgKey, name string, d varDecl) {
		if m[pk] == nil {
			m[pk] = map[string][]varDecl{}
		}
		m[pk][name] = append(m[pk][name], d)
	}
	for _, f := range files {
		if f.f == nil || f.noScopes {
			continue
		}
		f.tr = t
		for _, decl := range f.f.Decls {
			gen, ok := decl.(*ast.GenDecl)
			if !ok || gen.Tok != token.VAR {
				continue
			}
			for _, spec := range gen.Specs {
				vs, ok := spec.(*ast.ValueSpec)
				if !ok {
					continue
				}
				for i, name := range vs.Names {
					var expr ast.Expr
					switch {
					case len(vs.Names) == len(vs.Values):
						expr = vs.Values[i]
					case len(vs.Values) == 1:
						expr = vs.Values[0]
					}
					add(t.vars, f.pkgKey, name.Name, varDecl{file: f, expr: expr})
				}
			}
		}
		ast.Inspect(f.f, func(n ast.Node) bool {
			as, ok := n.(*ast.AssignStmt)
			if !ok {
				return true
			}
			for i, lhs := range as.Lhs {
				id, ok := lhs.(*ast.Ident)
				if !ok || id.Name == "_" {
					continue
				}
				var rhs ast.Expr
				multi := len(as.Lhs) != len(as.Rhs)
				if !multi {
					rhs = as.Rhs[i]
				} else if len(as.Rhs) == 1 {
					rhs = as.Rhs[0]
				}
				switch {
				case as.Tok == token.DEFINE && (id.Obj == nil || id.Obj.Decl == ast.Node(as)):
					// a new variable
				case !f.boundLocally(id) && as.Tok == token.ASSIGN:
					add(t.pkgAssigns, f.pkgKey, id.Name, varDecl{file: f, expr: rhs})
				case id.Obj != nil:
					if rhs != nil {
						t.localAssigns[id.Obj] = append(t.localAssigns[id.Obj], rhs)
					}
				}
			}
			return true
		})
	}
	return t
}

// followPkgVar adds what the initialisers and assignments of the package-level variable
// (pk, name) read to out.
func (t *tracer) followPkgVar(pk pkgKey, name string, out *operands, depth int) {
	key := pkgName{pk: pk, name: name}
	if out.pkgs[key] {
		return
	}
	out.pkgs[key] = true
	for _, d := range t.vars[pk][name] {
		if d.expr != nil {
			collectOperands(d.file, d.expr, out, depth+1)
		}
	}
	for _, d := range t.pkgAssigns[pk][name] {
		if d.expr != nil {
			collectOperands(d.file, d.expr, out, depth+1)
		}
	}
}

// followSelector — `pkg.name` of an import that resolves into the analysed set.
func (t *tracer) followSelector(imp importSpec, name string, out *operands, depth int) {
	if !imp.modMatched {
		return
	}
	for _, pk := range t.actx.pkgsByDir[imp.modDir] {
		t.followPkgVar(pk, name, out, depth)
	}
}

// pkgNameTraceable — whether the package-level name (pk, name) can be pinned: a declared
// function, or a variable whose every initialiser and assignment can be, or a name that
// is no variable of the analysed set (nil, a builtin).
func (t *tracer) pkgNameTraceable(pk pkgKey, name string, depth int) bool {
	if len(t.actx.pkgFuncs[pk][name]) > 0 {
		return true
	}
	decls := t.vars[pk][name]
	if len(decls) == 0 {
		return true
	}
	if isExported(name) && t.actx.pkgRouters != nil && t.actx.pkgRouters.selectorAssigned(name) {
		return false // assigned through `pkg.Name = ...` somewhere
	}
	for _, d := range append(append([]varDecl(nil), decls...), t.pkgAssigns[pk][name]...) {
		// A declaration without value holds nothing; a call that returns several values is
		// read like any call (its callee's results flow into every variable).
		if d.expr != nil && !traceable(d.file, d.expr, depth+1) {
			return false
		}
	}
	return true
}

// selectorTraceable — `pkg.name` of an import.
func (t *tracer) selectorTraceable(imp importSpec, name string, depth int) bool {
	if imp.importPath == "net/http" && name == "DefaultServeMux" {
		return false // the routes that http.HandleFunc registers: not one router of the analysed set
	}
	if !imp.modMatched {
		return true
	}
	if isExported(name) && t.actx.pkgRouters != nil && t.actx.pkgRouters.selectorAssigned(name) {
		return false
	}
	for _, pk := range t.actx.pkgsByDir[imp.modDir] {
		if !t.pkgNameTraceable(pk, name, depth) {
			return false
		}
	}
	return true
}
