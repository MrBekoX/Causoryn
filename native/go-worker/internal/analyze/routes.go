// routes.go — L3 route registration reading (Go).
//
// A call is a route registration only when its receiver is PROVEN to be a router
// of a claimed framework, and a route becomes an Endpoint only when its full
// path is proven:
//   - the receiver is an identifier bound (go/parser object resolution) to a
//     value that a constructor of the framework created (`gin.New()`,
//     `gin.Default()`, `echo.New()`, `chi.NewRouter()`, `http.NewServeMux()`,
//     `mux.NewRouter()`, resolved through the file's imports), a group, sub-router
//     or closure parameter derived from such a value with a literal prefix, or a
//     function parameter whose declared type is the framework's root router
//     (`*gin.Engine`, `*echo.Echo`, `*http.ServeMux`); `http.HandleFunc` is the
//     DefaultServeMux. An HTTP client, a path-keyed store or any other object
//     with a `Get`/`Put`/`Handle` method is an ordinary call;
//   - the path is the one the framework registers: every prefix (gin/echo
//     `Group`, chi `Route`/`Mount`, gorilla `PathPrefix(...).Subrouter()`) is
//     read and joined by the rule of that framework (gin `joinPaths`, echo
//     `Group.prefix + path`, chi `Mount` pattern + sub-route, gorilla
//     `TrimRight(prefix, "/") + path`). When a prefix may apply and cannot be
//     read (a group or chi.Router parameter, a non-literal prefix, a router that a
//     `Mount`/`Handle` call may mount elsewhere), no Endpoint is emitted and a
//     warning names the registration.
//
// Recognised registrations produce NO `CALLS` edge; the Endpoint node and its
// `ROUTES_TO` edge represent them.
package analyze

import (
	"fmt"
	"go/ast"
	"go/token"
	"strings"
)

type routeMatch struct {
	verbs   []string // one Endpoint per verb ("*" = every method)
	path    string   // the full path the framework registers
	handler ast.Expr
	// unplaced — a registration on a proven router whose full path is not
	// readable: no Endpoint is emitted.
	unplaced bool
	why      string
	// gate — a build constraint on the registration file, on the file of the router
	// it uses or on a helper call site that leads to it: the route exists only in some
	// configurations, so its ROUTES_TO is at most `heuristic` (protocol: Routes and gates).
	gate string
}

// analysisContext — tek Analyze koşumunun paylaşılan indeksleri ve
// çıktı toplayıcıları (parametre listesi patlamasın).
type analysisContext struct {
	fset                 *token.FileSet
	modRoots             []goModRoot
	pkgFuncs             map[pkgKey]map[string][]*funcInfo
	pkgsByDir            map[string][]pkgKey
	importablePkgs       []pkgKey
	importablePkgsByName map[string][]pkgKey
	methodsByName        map[string][]*funcInfo
	ifaceMethods         map[string][]string
	addNode              func(Node) NodeRef
	addEdge              func(Edge)
	addWarning           func(string) // charged against the response size budget
	declSpan             func(*fileCtx, token.Pos, token.Pos) *Span
	// mountedNames — names of the functions whose result is passed to a
	// Mount/Handle/Handler/StripPrefix call: a chi or gorilla router that such a
	// function creates may be mounted under a prefix that the worker does not follow.
	mountedNames map[string]bool
	// pkgRouters — the package-level router variables (pkg_routers.go).
	pkgRouters *pkgRouterIndex
	// helpers — the functions that take a router group (route_helpers.go).
	helpers *helperIndex
	// Candidate lists and package matches are computed once per key instead
	// of once per call (lazily allocated; see analyze.go).
	methodCandidates map[string]candidateList
	ifaceCandidates  map[string]candidateList
	importMatches    map[int]importMatch
	pkgCallees       map[calleeKey]pkgCallees
	pkgTexts         map[pkgKey]pkgLabel
}

// verbOf — the registration method names of a framework: the Go method name
// to the HTTP verb ("*" = every method).
func verbOf(fw, name string) (string, bool) {
	switch fw {
	case fwGin, fwEcho:
		switch name {
		case "GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS":
			return name, true
		}
	case fwChi:
		switch name {
		case "Get", "Post", "Put", "Patch", "Delete", "Head", "Options":
			return strings.ToUpper(name), true
		case "Handle", "HandleFunc":
			return "*", true
		}
	case fwHTTP, fwGorilla:
		if name == "Handle" || name == "HandleFunc" {
			return "*", true
		}
	}
	return "", false
}

// matchRoute — recognises a route registration whose receiver is a proven
// router; nil when the call is an ordinary call.
func (e *routeEnv) matchRoute(call *ast.CallExpr) *routeMatch {
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok {
		return nil
	}
	recv, ok := sel.X.(*ast.Ident)
	if !ok || len(call.Args) < 2 {
		return nil
	}
	var info *routerInfo
	if importPath, isImport := e.importPathOf(recv); isImport {
		// http.HandleFunc / http.Handle register on the DefaultServeMux.
		if importPath == "net/http" {
			info = &routerInfo{fw: fwHTTP, known: true}
		}
	} else {
		info = e.eval(recv)
	}
	if info == nil {
		return nil
	}
	verb, ok := verbOf(info.fw, sel.Sel.Name)
	if !ok {
		return nil
	}
	lit, ok := literalString(call.Args[0])
	if !ok || !strings.HasPrefix(lit, "/") {
		return nil
	}
	handler := call.Args[1]
	if info.fw == fwGin {
		handler = call.Args[len(call.Args)-1] // the chain's last function is the route's handler
	}
	match := &routeMatch{verbs: []string{verb}, handler: handler, gate: firstGate(info.gate, e.fi.file)}
	if !info.known {
		match.unplaced, match.why = true, "the path prefix of the group or router is not read"
		if info.why != "" {
			match.why += ": " + info.why
		}
		return match
	}
	match.path = joinPrefix(info.fw, info.prefix, lit)
	if info.fw == fwGorilla {
		verbs, why := e.gorillaVerbs(call)
		if why != "" {
			match.unplaced, match.why = true, why
			return match
		}
		match.verbs = verbs
	}
	return match
}

// gorillaVerbs — the methods of a gorilla route: `.Methods("GET", "POST")` on
// the registration call, "*" without one. A route value that is used in another
// way (assigned, returned, passed) may be restricted later: not readable.
func (e *routeEnv) gorillaVerbs(reg *ast.CallExpr) ([]string, string) {
	const unread = "the route value of the registration is used in a way that is not read"
	var verbs []string
	var current ast.Node = reg
	for {
		sel, isSel := e.parents[current].(*ast.SelectorExpr)
		if !isSel || sel.X != current {
			break
		}
		outer, isCall := e.parents[sel].(*ast.CallExpr)
		if !isCall || outer.Fun != ast.Expr(sel) {
			return nil, unread
		}
		if sel.Sel.Name == "Methods" {
			for _, arg := range outer.Args {
				value, ok := literalString(arg)
				if !ok {
					return nil, "the methods of the route are not literals"
				}
				verbs = append(verbs, strings.ToUpper(value))
			}
		}
		current = outer
	}
	if _, isStmt := e.parents[current].(*ast.ExprStmt); !isStmt {
		return nil, unread
	}
	if len(verbs) == 0 {
		return []string{"*"}, ""
	}
	return verbs, ""
}

// handleRoute — Endpoint node + (inline değilse) ROUTES_TO kenarı üretir.
func handleRoute(ctx *analysisContext, fi *funcInfo, match *routeMatch, call *ast.CallExpr) {
	line := ctx.declSpan(fi.file, call.Pos(), call.End()).StartLine
	if match.unplaced {
		ctx.addWarning(fmt.Sprintf(
			"%s: route registration '%s' (%s:%d) is on a router whose full path cannot be proven (%s); no Endpoint is emitted",
			AnalyzerID, sourceText(ctx.fset, fi.file, call.Fun), fi.file.relativePath, line, match.why,
		))
		return
	}
	for _, verb := range match.verbs {
		handleRouteVerb(ctx, fi, match, verb, call, line)
	}
}

func handleRouteVerb(ctx *analysisContext, fi *funcInfo, match *routeMatch, verb string, call *ast.CallExpr, line int) {
	endpointRef := ctx.addNode(Node{
		Kind:          "Endpoint",
		QualifiedName: verb + " " + match.path,
		Language:      "go",
		RelativePath:  fi.file.relativePath,
		Attributes:    map[string]any{"method": verb, "path": match.path},
	})

	if _, isLit := match.handler.(*ast.FuncLit); isLit {
		ctx.addWarning(fmt.Sprintf(
			"%s: inline anonymous route handler '%s %s' (%s:%d) — the Endpoint is kept, no ROUTES_TO is produced",
			AnalyzerID, verb, match.path, fi.file.relativePath, line,
		))
		return
	}

	target := classifyHandler(ctx, fi, match.handler)
	if target == nil {
		ctx.addWarning(fmt.Sprintf(
			"%s: the route handler for '%s %s' could not be resolved (%s:%d)",
			AnalyzerID, verb, match.path, fi.file.relativePath, line,
		))
		return
	}

	if match.gate != "" && target.resolution == ResolutionVerified {
		target = gatedRouteTarget(target, match.gate)
	}

	resolutionText := map[string]string{
		ResolutionVerified:   "verified",
		ResolutionHeuristic:  "heuristic",
		ResolutionUnresolved: "unresolved",
	}[target.resolution]

	for _, to := range target.refs() {
		ctx.addEdge(Edge{
			Kind:       EdgeRoutesTo,
			From:       endpointRef,
			To:         to,
			Resolution: target.resolution,
			Evidence: []Evidence{{
				Kind:            EvidenceKindRouteReg,
				Span:            ctx.declSpan(fi.file, call.Pos(), call.End()),
				AnalyzerID:      AnalyzerID,
				AnalyzerVersion: AnalyzerVersion,
				Rationale: fmt.Sprintf(
					"ROUTES_TO: route registration call '%s %s' (http.HandleFunc / gin-echo-chi pattern) resolved to handler %s (%s).",
					verb, match.path, to.QualifiedName, resolutionText,
				),
			}},
			Ambiguity: target.ambiguity,
		})
	}
}

// gatedRouteTarget — the handler edge of a route that exists only under a build
// constraint: `heuristic`, with the gate as the ambiguity reason. The Endpoint is kept.
func gatedRouteTarget(target *callTarget, gate string) *callTarget {
	reason := gate + "; whether the route is registered depends on the build context, which is not known (heuristic)."
	capped := *target
	capped.resolution = ResolutionHeuristic
	capped.ambiguity = &Ambiguity{Candidates: []string{target.ref.QualifiedName}, Reason: reason}
	return &capped
}

// classifyHandler — route handler ifadesi için resolution tablosu
// (classifyExpr ile aynı tablo; rationale ROUTES_TO gerekçesidir).
func classifyHandler(ctx *analysisContext, fi *funcInfo, expr ast.Expr) *callTarget {
	switch h := expr.(type) {
	case *ast.Ident:
		return classifyIdent(ctx, fi, h, "ROUTES_TO", true)
	default:
		text := sourceText(ctx.fset, fi.file, expr)
		target := classifyExpr(ctx, fi, expr)
		if target == nil {
			return nil
		}
		// classifyExpr gerekçesi CALLS odaklıdır; UnknownExternal metnini
		// handler bağlamında da koruyarak döndürür.
		if target.resolution == ResolutionUnresolved && text != "" {
			target.ref = NodeRef{Kind: "UnknownExternal", QualifiedName: text}
		}
		return target
	}
}

// collectMountedNames — the names of the functions whose result is an argument of a
// Mount / Handle / Handler / StripPrefix call.
func collectMountedNames(funcs []*funcInfo) map[string]bool {
	names := map[string]bool{}
	for _, fi := range funcs {
		if fi.decl.Body == nil {
			continue
		}
		ast.Inspect(fi.decl.Body, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			var callee string
			switch f := call.Fun.(type) {
			case *ast.SelectorExpr:
				callee = f.Sel.Name
			case *ast.Ident:
				callee = f.Name
			}
			switch callee {
			case "Mount", "Handle", "Handler", "StripPrefix":
				for _, arg := range call.Args {
					if name := producedBy(arg, 0); name != "" {
						names[name] = true
					}
				}
			}
			return true
		})
	}
	return names
}

// producedBy — the name of the function whose call produces e (through local
// variables), "" when there is none.
func producedBy(e ast.Expr, depth int) string {
	if depth > 3 {
		return ""
	}
	switch v := e.(type) {
	case *ast.ParenExpr:
		return producedBy(v.X, depth+1)
	case *ast.UnaryExpr:
		return producedBy(v.X, depth+1)
	case *ast.CallExpr:
		switch f := v.Fun.(type) {
		case *ast.Ident:
			return f.Name
		case *ast.SelectorExpr:
			return f.Sel.Name
		}
	case *ast.Ident:
		if v.Obj == nil {
			return ""
		}
		switch d := v.Obj.Decl.(type) {
		case *ast.AssignStmt:
			if len(d.Lhs) == len(d.Rhs) {
				for i, lhs := range d.Lhs {
					if id, ok := lhs.(*ast.Ident); ok && id.Obj == v.Obj {
						return producedBy(d.Rhs[i], depth+1)
					}
				}
			}
		case *ast.ValueSpec:
			if len(d.Names) == len(d.Values) {
				for i, id := range d.Names {
					if id.Obj == v.Obj {
						return producedBy(d.Values[i], depth+1)
					}
				}
			}
		}
	}
	return ""
}
