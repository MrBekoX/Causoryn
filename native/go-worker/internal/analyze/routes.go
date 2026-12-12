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
	// rid, fw — the router the registration is on and its framework (route_dups.go).
	rid *routerID
	fw  string
}

// analysisContext — tek Analyze koşumunun paylaşılan indeksleri ve
// çıktı toplayıcıları (parametre listesi patlamasın).
type analysisContext struct {
	// paramIDs — the router ids that a router-typed parameter gets (a helper `func(r *gin.Engine)`):
	// the router passed at its call sites is not tied to them.
	paramIDs             map[*routerID]bool
	fset                 *token.FileSet
	modRoots             []goModRoot
	workRoots            []goWorkRoot
	pkgFuncs             map[pkgKey]map[string][]*funcInfo
	pkgsByDir            map[string][]pkgKey
	importablePkgs       []pkgKey
	importablePkgsByName map[string][]pkgKey
	methodsByName        map[string][]*funcInfo
	ifaceMethods         map[string][]string
	typeIndex            map[pkgKey]map[string]*typeInfo
	addNode              func(Node) NodeRef
	addEdge              func(Edge)
	addWarning           func(string) // charged against the response size budget
	declSpan             func(*fileCtx, token.Pos, token.Pos) *Span
	// mountedNames — names of the functions whose result flows into a
	// Mount/Handle/Handler/StripPrefix call: a chi or gorilla router that such a
	// function creates may be mounted under a prefix that the worker does not follow.
	mountedNames map[fnKey]bool
	// mounts — the StripPrefix, served and untraced-mount facts (route_mounts.go).
	mounts *mountIndex
	// routeLog — the ROUTES_TO edges of the registrations, held until every registration of
	// every router is read (route_dups.go).
	routeLog *routeLog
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

// isHTTPToken reports whether s is a non-empty RFC 9110 HTTP token (Go net/http validMethod).
func isHTTPToken(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') {
			continue
		}
		switch c {
		case '!', '#', '$', '%', '&', '\'', '*', '+', '-', '.', '^', '_', '`', '|', '~':
			continue
		default:
			return false
		}
	}
	return true
}

// parseServeMuxPattern parses a Go 1.22+ net/http.ServeMux pattern of the form
// "[METHOD ][HOST]/[PATH]". When METHOD is omitted, method is "*". Any host
// prefix is preserved on the returned path so host-scoped patterns keep their
// net/http identity.
func parseServeMuxPattern(raw string) (method, patternPath string, ok bool) {
	if raw == "" {
		return "", "", false
	}
	method = "*"
	rest := raw
	if i := strings.IndexAny(raw, " \t"); i >= 0 {
		m := raw[:i]
		if !isHTTPToken(m) {
			return "", "", false
		}
		method = m
		rest = strings.TrimLeft(raw[i+1:], " \t")
	}
	slash := strings.IndexByte(rest, '/')
	if slash < 0 {
		return "", "", false
	}
	host := rest[:slash]
	if strings.ContainsAny(host, " \t{}") {
		return "", "", false
	}
	return method, rest, true
}

// matchRoute — recognises a route registration whose receiver is a proven
// router; nil when the call is an ordinary call.
func (e *routeEnv) matchRoute(call *ast.CallExpr) *routeMatch {
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok || len(call.Args) < 2 {
		return nil
	}
	var info *routerInfo
	if recv, isIdent := sel.X.(*ast.Ident); isIdent {
		if importPath, isImport := e.importPathOf(recv); isImport {
			// http.HandleFunc / http.Handle register on the DefaultServeMux.
			if importPath == "net/http" {
				info = &routerInfo{fw: fwHTTP, known: true, id: &defaultMuxID}
				if e.actx.mounts.defaultMuxMoved {
					info = &routerInfo{fw: fwHTTP, why: whyDefaultMux, id: &defaultMuxID}
				}
			}
		} else {
			info = e.eval(recv)
		}
	} else {
		info = e.eval(sel.X)
	}
	if info == nil {
		return nil
	}
	verb, ok := verbOf(info.fw, sel.Sel.Name)
	if !ok {
		return nil
	}
	lit, ok := literalString(call.Args[0])
	if !ok {
		return nil
	}
	routePath := lit
	if info.fw == fwHTTP {
		var muxVerb string
		muxVerb, routePath, ok = parseServeMuxPattern(lit)
		if !ok {
			return nil
		}
		verb = muxVerb
	} else if !strings.HasPrefix(lit, "/") {
		return nil
	}
	handler := call.Args[1]
	if info.fw == fwGin {
		handler = call.Args[len(call.Args)-1] // the chain's last function is the route's handler
	}
	match := &routeMatch{verbs: []string{verb}, handler: handler, gate: firstGate(info.gate, e.fi.file), rid: info.id, fw: info.fw}
	if !info.known {
		match.unplaced, match.why = true, "the path prefix of the group or router is not read"
		if info.why != "" {
			match.why += ": " + info.why
		}
		return match
	}
	match.path = joinPrefix(info.fw, info.prefix, routePath)
	if info.fw == fwEcho && !strings.HasPrefix(match.path, "/") {
		// echo router.go normalizePathSlash (v4 and v5): the router adds the leading "/" that
		// a slash-less group prefix leaves out.
		match.path = "/" + match.path
	}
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
	if isTestFileName(fi.file.relativePath) {
		// The router of a test is built only while the test runs (route_helpers.go caps a
		// helper with a call site in a test file for the same reason).
		ctx.addWarning(fmt.Sprintf(
			"%s: route registration '%s' (%s:%d) is on a router whose full path cannot be proven (the registration is in a test file: the route exists only while the test runs); no Endpoint is emitted",
			AnalyzerID, sourceText(ctx.fset, fi.file, call.Fun), fi.file.relativePath, line,
		))
		return
	}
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
		ctx.logRoute(match, verb, call, fi.file, Edge{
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
		target := classifyExprWithMode(ctx, fi, expr, true)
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
