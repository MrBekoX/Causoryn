// route_dups.go — one Endpoint with several verified handlers.
//
// A router that registers the same method and path more than once (a registration in
// each branch of an `if`, a later registration that replaces an earlier one) serves one
// handler at run time; which one the source alone does not say. Every ROUTES_TO edge of
// such a registration is `heuristic`, with the registered handlers as the candidates.
//
// A chi `Handle` / `HandleFunc` registers every method. A method-specific registration on
// the same path of the same router takes its method from it (chi tree.go setEndpoint), so
// the `*` registration is `heuristic` there.
//
// The edges are held until every function body is read (extractBodyEdges), because the
// registrations of one router may lie in several functions and files.
package analyze

import (
	"go/ast"
	"go/token"
	"sort"
	"strings"
)

type regKey struct {
	id   *routerID
	verb string
	path string
}

type pathKey struct {
	id   *routerID
	path string
}

type loggedRoute struct {
	edge Edge
	key  regKey
	site token.Pos
	star bool // a chi `*` registration
}

type routeLog struct {
	edges []loggedRoute
	sites map[regKey]map[token.Pos]bool
	verbs map[pathKey]map[string]bool
	// mainDir — the directory of a `package main` file that registers on the DefaultServeMux
	// ("" for a file of another package): each main package is a program with its own mux.
	mainDir map[token.Pos]string
}

// logRoute holds the ROUTES_TO edge of a registration (or emits it at once when the router is not identified).
func (ctx *analysisContext) logRoute(match *routeMatch, verb string, call *ast.CallExpr, file *fileCtx, edge Edge) {
	if match.rid == nil {
		ctx.addEdge(edge)
		return
	}
	log := ctx.routeLog
	if log == nil {
		log = &routeLog{sites: map[regKey]map[token.Pos]bool{}, verbs: map[pathKey]map[string]bool{}, mainDir: map[token.Pos]string{}}
		ctx.routeLog = log
	}
	if match.rid == &defaultMuxID && file.pkgName == "main" {
		log.mainDir[call.Pos()] = file.dir
	}
	key := regKey{id: match.rid, verb: verb, path: match.path}
	if log.sites[key] == nil {
		log.sites[key] = map[token.Pos]bool{}
	}
	log.sites[key][call.Pos()] = true
	pk := pathKey{id: match.rid, path: match.path}
	if log.verbs[pk] == nil {
		log.verbs[pk] = map[string]bool{}
	}
	log.verbs[pk][verb] = true
	log.edges = append(log.edges, loggedRoute{edge: edge, key: key, site: call.Pos(), star: match.fw == fwChi && verb == "*"})
}

const (
	reasonDuplicate = "the router registers this method and path more than once; which handler serves it depends on the run (heuristic)."
	reasonStarLater = "a later `Handle` of the router on this path registers every method and replaces this registration (heuristic)."
	reasonStarShare = "the router also registers a method-specific route on this path, which takes its method from this registration for every other method only (heuristic)."
)

// flushRoutes emits the held ROUTES_TO edges, capping those that the rules above name.
func (ctx *analysisContext) flushRoutes() {
	log := ctx.routeLog
	if log == nil {
		return
	}
	ctx.routeLog = nil
	for key, sites := range log.sites {
		if key.id == &defaultMuxID && len(sites) > 1 && log.distinctMains(sites) {
			// one registration per program: no two of them share a DefaultServeMux
			log.sites[key] = map[token.Pos]bool{token.NoPos: true}
		}
	}
	// A registration on a router parameter may be on any router of a call site: the same
	// method and path registered anywhere else makes every one of them a duplicate.
	type vp struct{ verb, path string }
	group := map[vp][]regKey{}
	for key := range log.sites {
		group[vp{key.verb, key.path}] = append(group[vp{key.verb, key.path}], key)
	}
	for _, keys := range group {
		param, all := false, map[token.Pos]bool{}
		for _, key := range keys {
			param = param || ctx.paramIDs[key.id]
			for p := range log.sites[key] {
				all[p] = true
			}
		}
		if param && len(all) > 1 {
			for _, key := range keys {
				log.sites[key] = all
			}
		}
	}
	candidates := map[regKey][]string{}
	for _, r := range log.edges {
		if len(log.sites[r.key]) > 1 {
			candidates[r.key] = append(candidates[r.key], r.edge.To.QualifiedName)
		}
	}
	lastStar := map[pathKey]int{}
	for i, r := range log.edges {
		if r.star {
			lastStar[pathKey{id: r.key.id, path: r.key.path}] = i
		}
	}
	for i, r := range log.edges {
		edge := r.edge
		switch {
		case len(log.sites[r.key]) > 1:
			list := candidates[r.key]
			sort.Strings(list)
			edge = capRoute(edge, dedupSorted(list), reasonDuplicate)
		case r.star && len(log.verbs[pathKey{id: r.key.id, path: r.key.path}]) > 1:
			edge = capRoute(edge, []string{edge.To.QualifiedName}, reasonStarShare)
		case !r.star && lastStar[pathKey{id: r.key.id, path: r.key.path}] > i:
			edge = capRoute(edge, []string{edge.To.QualifiedName}, reasonStarLater)
		}
		ctx.addEdge(edge)
	}
}

// distinctMains — every site is in a `package main` file, and no two in the same directory.
func (log *routeLog) distinctMains(sites map[token.Pos]bool) bool {
	seen := map[string]bool{}
	for pos := range sites {
		dir, ok := log.mainDir[pos]
		if !ok || seen[dir] {
			return false
		}
		seen[dir] = true
	}
	return true
}

func dedupSorted(list []string) []string {
	out := list[:0:0]
	for i, s := range list {
		if i == 0 || s != list[i-1] {
			out = append(out, s)
		}
	}
	return out
}

// capRoute — the edge as `heuristic` with the candidates and the reason (no change to an edge that is not verified).
func capRoute(edge Edge, candidates []string, reason string) Edge {
	if edge.Resolution != ResolutionVerified {
		return edge
	}
	edge.Resolution = ResolutionHeuristic
	edge.Ambiguity = &Ambiguity{Candidates: candidates, Reason: reason}
	evidence := make([]Evidence, len(edge.Evidence))
	copy(evidence, edge.Evidence)
	for i := range evidence {
		evidence[i].Rationale = strings.TrimSuffix(evidence[i].Rationale, "(verified).") + "(heuristic)."
	}
	edge.Evidence = evidence
	return edge
}
