// route_foreign.go — values that the analysed set does not define: the receiver of a method call
// that is a library value, an interface, a type parameter or a function that returns one (such a
// method is none of the set's methods by name).
package analyze

import "go/ast"

// libraryMethodResult — every method of the analysed set called name returns a single library type.
func (f *fileCtx) libraryMethodResult(name string) bool {
	if f.tr == nil || f.tr.actx == nil {
		return false
	}
	fns := f.tr.actx.methodsByName[name]
	if len(fns) == 0 {
		return false
	}
	for _, fi := range fns {
		res := fi.decl.Type.Results
		if res == nil || len(res.List) != 1 || len(res.List[0].Names) > 1 || !libraryType(fi.file, res.List[0].Type) {
			return false
		}
	}
	return true
}

// interfaceType — t is an interface type: a literal, a type parameter, a name that this file declares as one, a
// name that another file of the package declares as one, or such a name of an analysed
// package (a value of it may be a library value: its methods are none of ours by name).
// The type index of the request answers; nothing is traced.
func (f *fileCtx) interfaceType(t ast.Expr) bool {
	if star, ok := t.(*ast.StarExpr); ok {
		t = star.X // a pointer to an interface has no methods; stay with the cap
	}
	switch v := t.(type) {
	case *ast.InterfaceType:
		return true
	case *ast.Ident:
		if v.Obj != nil {
			switch d := v.Obj.Decl.(type) {
			case *ast.TypeSpec:
				_, isIface := d.Type.(*ast.InterfaceType)
				return isIface
			case *ast.Field:
				return v.Obj.Kind == ast.Typ // a type parameter: its methods come from the constraint
			}
			return false
		}
		return f.tr != nil && f.tr.actx != nil && f.isInterfaceIn([]pkgKey{f.pkgKey}, v.Name)
	case *ast.SelectorExpr:
		id, ok := v.X.(*ast.Ident)
		if !ok || !f.isImportName(id) || f.tr == nil || f.tr.actx == nil {
			return false
		}
		if imp := f.imports[id.Name]; imp.modMatched {
			return f.isInterfaceIn(f.tr.actx.pkgsByDir[imp.modDir], v.Sel.Name)
		}
	}
	return false
}

// isInterfaceIn — name is declared as an interface type in one of the packages.
func (f *fileCtx) isInterfaceIn(pks []pkgKey, name string) bool {
	for _, pk := range pks {
		if ti := f.tr.actx.typeIndex[pk][name]; ti != nil && ti.kind == "Interface" {
			return true
		}
	}
	return false
}

// foreignType — a value of the type t may be one that the analysed set does not define: a type
// of a library, an interface, or a struct that embeds one (its methods are promoted from it).
func (f *fileCtx) foreignType(t ast.Expr) bool {
	return libraryType(f, t) || f.interfaceType(t) || f.embedsForeign(t)
}

// embedsForeign — t names (a pointer to) a struct type of the package that has an embedded field
// of a library or interface type.
func (f *fileCtx) embedsForeign(t ast.Expr) bool {
	if star, ok := t.(*ast.StarExpr); ok {
		t = star.X
	}
	id, ok := t.(*ast.Ident)
	if !ok {
		return false
	}
	var spec *ast.TypeSpec
	owner := f
	if id.Obj != nil {
		spec, _ = id.Obj.Decl.(*ast.TypeSpec)
	} else if f.tr != nil && f.tr.actx != nil {
		if ti := f.tr.actx.typeIndex[f.pkgKey][id.Name]; ti != nil {
			spec, owner = ti.spec, ti.file
		}
	}
	if spec == nil {
		return false
	}
	st, ok := spec.Type.(*ast.StructType)
	if !ok || st.Fields == nil {
		return false
	}
	for _, field := range st.Fields.List {
		if len(field.Names) > 0 {
			continue
		}
		e := field.Type
		if star, ok := e.(*ast.StarExpr); ok {
			e = star.X
		}
		if libraryType(owner, e) || owner.interfaceType(e) {
			return true
		}
	}
	return false
}

// libraryFuncType — t is a function type whose only result is a library type.
func (f *fileCtx) libraryFuncType(t ast.Expr) bool {
	ft, ok := t.(*ast.FuncType)
	if !ok || ft.Results == nil || len(ft.Results.List) != 1 || len(ft.Results.List[0].Names) > 1 {
		return false
	}
	return libraryType(f, ft.Results.List[0].Type)
}

// libraryFuncValue — the local function value id (a method value `c := s.compressor`, a function
// literal, a function parameter or variable of a function type) returns a library value.
func (f *fileCtx) libraryFuncValue(id *ast.Ident) bool {
	if id.Obj == nil || !f.boundLocally(id) {
		return false
	}
	fromExpr := func(e ast.Expr) bool {
		switch v := ast.Unparen(e).(type) {
		case *ast.FuncLit:
			return f.libraryFuncType(v.Type)
		case *ast.SelectorExpr:
			if x, ok := v.X.(*ast.Ident); ok && f.isImportName(x) {
				return false
			}
			return f.libraryMethodResult(v.Sel.Name)
		}
		return false
	}
	switch d := id.Obj.Decl.(type) {
	case *ast.AssignStmt:
		if len(d.Lhs) == len(d.Rhs) {
			for i, lhs := range d.Lhs {
				if l, ok := lhs.(*ast.Ident); ok && l.Obj == id.Obj {
					return fromExpr(d.Rhs[i])
				}
			}
		}
	case *ast.ValueSpec:
		if d.Type != nil {
			return f.libraryFuncType(d.Type)
		}
		for i, n := range d.Names {
			if n.Obj == id.Obj && len(d.Names) == len(d.Values) {
				return fromExpr(d.Values[i])
			}
		}
	case *ast.Field:
		return f.libraryFuncType(d.Type)
	}
	return false
}
