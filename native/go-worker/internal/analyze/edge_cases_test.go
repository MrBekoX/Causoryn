package analyze

import "testing"

func TestServeMux122Patterns(t *testing.T) {
	src := `package main

import "net/http"

func getOrder(w http.ResponseWriter, r *http.Request) {}
func createOrder(w http.ResponseWriter, r *http.Request) {}
func rootIndex(w http.ResponseWriter, r *http.Request) {}
func hostOnly(w http.ResponseWriter, r *http.Request) {}
func hostMethod(w http.ResponseWriter, r *http.Request) {}

func main() {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /orders/{id}", getOrder)
	http.HandleFunc("POST /orders", createOrder)
	mux.HandleFunc("GET /{$}", rootIndex)
	mux.HandleFunc("example.com/hello", hostOnly)
	mux.HandleFunc("GET example.com/x", hostMethod)
	mux.HandleFunc("no-slash", getOrder)
	mux.HandleFunc("bad method /x", getOrder)
	mux.HandleFunc("", getOrder)
}
`
	res := modRun(file("main.go", src))
	want := "* example.com/hello -> main.hostOnly [verified]; GET /orders/{id} -> main.getOrder [verified]; GET /{$} -> main.rootIndex [verified]; GET example.com/x -> main.hostMethod [verified]; POST /orders -> main.createOrder [verified]"
	if got := routeEdges(res); got != want {
		t.Fatalf("ServeMux 1.22 routes:\ngot:  %s\nwant: %s", got, want)
	}
}

func TestChainedRouterGroupCalls(t *testing.T) {
	src := `package main

import (
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/go-chi/chi/v5"
	"github.com/gorilla/mux"
	"github.com/labstack/echo/v4"
)

func mwGin(c *gin.Context) {}
func mwChi(next http.Handler) http.Handler { return next }
func listOrders(c *gin.Context) {}
func nestedOrder(c *gin.Context) {}
func usedOrder(c *gin.Context) {}
func createItem(c echo.Context) error { return nil }
func chiProfile(w http.ResponseWriter, r *http.Request) {}
func chiRouted(w http.ResponseWriter, r *http.Request) {}
func gorillaGet(w http.ResponseWriter, r *http.Request) {}

type FakeClient struct{}
func (FakeClient) Group(p string) FakeClient { return FakeClient{} }
func (FakeClient) GET(p string, h func(*gin.Context)) {}

func main() {
	r := gin.New()
	r.Group("/api").GET("/orders", listOrders)
	r.Group("/api").Group("/v2").POST("/orders", nestedOrder)
	r.Group("/api").Use(mwGin).GET("/used", usedOrder)

	e := echo.New()
	e.Group("/v1").POST("/items", createItem)

	c := chi.NewRouter()
	c.With(mwChi).Get("/profile", chiProfile)
	c.Route("/r", nil).Get("/x", chiRouted)

	m := mux.NewRouter()
	m.PathPrefix("/sub").Subrouter().HandleFunc("/{id}", gorillaGet).Methods("GET", "DELETE")

	var client FakeClient
	client.Group("/fake").GET("/nope", listOrders)
}
`
	res := modRun(file("main.go", src))
	want := "DELETE /sub/{id} -> main.gorillaGet [verified]; GET /api/orders -> main.listOrders [verified]; GET /api/used -> main.usedOrder [verified]; GET /profile -> main.chiProfile [verified]; GET /r/x -> main.chiRouted [verified]; GET /sub/{id} -> main.gorillaGet [verified]; POST /api/v2/orders -> main.nestedOrder [verified]; POST /v1/items -> main.createItem [verified]"
	if got := routeEdges(res); got != want {
		t.Fatalf("chained router calls:\ngot:  %s\nwant: %s", got, want)
	}
}

func TestGenericInstantiationCallsAndIndexExclusion(t *testing.T) {
	res := AnalyzeWithModules([]SourceFile{
		file("shared/map.go", "package shared\n\nfunc Map[A, B any](v A) B {\n\tvar z B\n\treturn z\n}\n"),
		file("calc.go", `package calc

import "example.com/calc/shared"

func Identity[T any](v T) T { return v }
func Pair[A, B any](a A, b B) {}

type Holder struct { handlers []func() }
func (Holder) handlersMethod() {}

func Run(handlers []func(), h Holder) {
	_ = Identity[int](1)
	Pair[string, int]("a", 2)
	Pair[string]("a", 2)
	_ = shared.Map[int, string](1)
	handlers[0]()
	h.handlers[0]()
}
`),
	}, []ModuleFile{goMod("go.mod", "example.com/calc")}, 0)

	mustEdge(t, res.Edges, EdgeCalls, "calc.Run", "calc.Identity", ResolutionVerified)
	mustEdge(t, res.Edges, EdgeCalls, "calc.Run", "calc.Pair", ResolutionVerified)
	mustEdge(t, res.Edges, EdgeCalls, "calc.Run", "shared.Map", ResolutionVerified)
	mustEdge(t, res.Edges, EdgeCalls, "calc.Run", "handlers[0]", ResolutionUnresolved)
	mustEdge(t, res.Edges, EdgeCalls, "calc.Run", "h.handlers[0]", ResolutionUnresolved)
}

func TestDotImportsCallsEmbeddingAndScoping(t *testing.T) {
	res := AnalyzeWithModules([]SourceFile{
		file("shared/util.go", "package shared\n\ntype Base struct{}\ntype Tag string\nfunc Help() {}\nfunc secret() {}\n"),
		file("shared/util_test.go", "package shared\n\nfunc TestOnly() {}\n"),
		file("other/other.go", "package other\n\nfunc Clash() {}\n"),
		file("other2/other2.go", "package other2\n\nfunc Clash() {}\n"),
		file("cmd/api/main.go", `package main

import (
	. "example.com/app/shared"
	. "example.com/app/other"
	. "example.com/app/other2"
)

type Service struct {
	Base
}

func main() {
	Help()
	secret()
	TestOnly()
	_ = Tag("x")
	Clash()
	shadow := func() {}
	shadow()
}
`),
	}, []ModuleFile{goMod("go.mod", "example.com/app")}, 0)

	mustEdge(t, res.Edges, EdgeCalls, "main.main", "shared.Help", ResolutionVerified)
	mustEdge(t, res.Edges, EdgeInherits, "main.Service", "shared.Base", ResolutionVerified)

	// Unexported or _test.go funcs must NOT resolve via dot import.
	if findEdgeOfKind(res.Edges, EdgeCalls, "main.main", "shared.secret") != nil {
		t.Fatalf("unexported dot-imported function must not resolve")
	}
	if findEdgeOfKind(res.Edges, EdgeCalls, "main.main", "shared.TestOnly") != nil {
		t.Fatalf("_test.go function must not resolve via dot import")
	}
	// Dot-imported type conversion Tag("x") must not emit a CALLS edge.
	if findEdgeOfKind(res.Edges, EdgeCalls, "main.main", "Tag") != nil {
		t.Fatalf("dot-imported type conversion Tag(\"x\") must not emit CALLS")
	}
	// Competing dot imports must stay heuristic with ambiguity.
	e1 := mustEdge(t, res.Edges, EdgeCalls, "main.main", "other.Clash", ResolutionHeuristic)
	if e1.Ambiguity == nil || len(e1.Ambiguity.Candidates) != 2 {
		t.Fatalf("expected heuristic ambiguity with 2 candidates for competing dot imports, got %+v", e1.Ambiguity)
	}
	mustEdge(t, res.Edges, EdgeCalls, "main.main", "other2.Clash", ResolutionHeuristic)
}

func TestTypeConversionsAndLocalShadowing(t *testing.T) {
	res := AnalyzeWithModules([]SourceFile{
		file("shared/types.go", "package shared\n\ntype RemoteID string\n"),
		file("ids.go", `package conv

import "example.com/conv/shared"

type OrderID string
type Box[T any] []T

func Wrap(raw string) OrderID {
	_ = shared.RemoteID(raw)
	_ = Box[int](nil)
	return OrderID(raw)
}

func Shadowed(raw string) string {
	OrderID := func(s string) string { return s }
	return OrderID(raw)
}
`),
	}, []ModuleFile{goMod("go.mod", "example.com/conv")}, 0)

	if findEdgeOfKind(res.Edges, EdgeCalls, "conv.Wrap", "OrderID") != nil {
		t.Fatalf("same-package OrderID(raw) conversion must not emit CALLS")
	}
	if findEdgeOfKind(res.Edges, EdgeCalls, "conv.Wrap", "shared.RemoteID") != nil {
		t.Fatalf("imported shared.RemoteID(raw) conversion must not emit CALLS")
	}
	if findEdgeOfKind(res.Edges, EdgeCalls, "conv.Wrap", "Box[int]") != nil {
		t.Fatalf("generic Box[int](nil) conversion must not emit CALLS")
	}
	// Local variable shadowing the type name IS a function call, not a conversion.
	mustEdge(t, res.Edges, EdgeCalls, "conv.Shadowed", "OrderID", ResolutionUnresolved)
}

func TestGoWorkUseAndReplaceResolution(t *testing.T) {
	goWork := ModuleFile{
		RelativePath: "go.work",
		Content: "go 1.25\n\nuse (\n\t./api\n\t./shared\n)\n\nreplace (\n\texample.com/legacy => ./shared\n\texample.com/versioned v1.0.0 => ./shared\n\texample.com/remote => example.com/other v2.0.0\n)\n",
	}
	res := AnalyzeWithModules([]SourceFile{
		file("shared/util.go", "package shared\n\nfunc Help() {}\n"),
		file("api/main.go", "package main\n\nimport (\n\t\"example.com/legacy\"\n\tver \"example.com/versioned\"\n\t\"example.com/remote\"\n)\n\nfunc main() {\n\tshared.Help()\n\tver.Help()\n\tremote.Call()\n}\n"),
		file("outside/main.go", "package main\n\nimport \"example.com/legacy\"\n\nfunc main() { legacy.Help() }\n"),
	}, []ModuleFile{
		goWork,
		goMod("shared/go.mod", "example.com/shared"),
		goMod("api/go.mod", "example.com/api"),
		goMod("outside/go.mod", "example.com/outside"),
	}, 0)

	// go.work replace resolves api/main.go -> shared/util.go as verified IMPORTS and CALLS.
	mustEdge(t, res.Edges, EdgeImports, "api/main.go", "shared/util.go", ResolutionVerified)
	mustEdge(t, res.Edges, EdgeCalls, "main.main", "shared.Help", ResolutionVerified)

	// Non-local replace stays external heuristic.
	mustEdge(t, res.Edges, EdgeImports, "api/main.go", "example.com/remote", ResolutionHeuristic)

	// Module outside go.work `use` is NOT governed by go.work replaces.
	mustEdge(t, res.Edges, EdgeImports, "outside/main.go", "example.com/legacy", ResolutionHeuristic)
}
