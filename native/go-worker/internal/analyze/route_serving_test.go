package analyze

import (
	"sort"
	"strings"
	"testing"
)

// routeEdges — "METHOD path -> handler [resolution]" of every ROUTES_TO edge, sorted.
func routeEdges(r Result) string {
	var out []string
	for _, e := range r.Edges {
		if e.Kind == "ROUTES_TO" {
			from := strings.TrimPrefix(e.From.QualifiedName, "endpoint(")
			out = append(out, from+" -> "+e.To.QualifiedName+" ["+string(e.Resolution)+"]")
		}
	}
	sort.Strings(out)
	return strings.Join(out, "; ")
}

func testNames(r Result) string {
	var out []string
	for _, n := range r.Nodes {
		if n.Kind == "Test" {
			out = append(out, n.QualifiedName)
		}
	}
	sort.Strings(out)
	return strings.Join(out, "; ")
}

// Every local router among the operands of a Mount is mounted: a wrapper around it does
// not make its routes root routes. A bare ident keeps its literal prefix.
func TestMountOperandsAreMountedRouters(t *testing.T) {
	cases := []struct{ name, body, want string }{
		{"wrapped by a call", "func Router() http.Handler {\n\tr := chi.NewRouter()\n\tr.Get(\"/health\", h)\n\tapi := chi.NewRouter()\n\tapi.Get(\"/users\", h)\n\tr.Mount(\"/api\", http.StripPrefix(\"/x\", api))\n\treturn r\n}\n", "GET /health"},
		{"wrapped by a local alias", "func Router() http.Handler {\n\tr := chi.NewRouter()\n\tr.Get(\"/health\", h)\n\tapi := chi.NewRouter()\n\tapi.Get(\"/users\", h)\n\tw := http.AllowQuerySemicolons(api)\n\tr.Mount(\"/api\", w)\n\treturn r\n}\n", "GET /health"},
		{"a bare ident is joined", "func Router() http.Handler {\n\tr := chi.NewRouter()\n\tr.Get(\"/health\", h)\n\tapi := chi.NewRouter()\n\tapi.Get(\"/users\", h)\n\tr.Mount(\"/api\", api)\n\treturn r\n}\n", "GET /api/users; GET /health"},
		{"a function literal is traceable", "func Router() http.Handler {\n\tr := chi.NewRouter()\n\tr.Get(\"/health\", h)\n\tr.Mount(\"/x\", http.HandlerFunc(h))\n\treturn r\n}\n", "GET /health"},
	}
	for _, c := range cases {
		if got := endpointNames(modRun(file("app.go", chiHead+c.body))); got != c.want {
			t.Errorf("%s: endpoints %q, want %q", c.name, got, c.want)
		}
	}
}

// A returned router is served; a router that is only mounted, or built by a method whose
// name several types declare, is not.
func TestServedByReturnOnly(t *testing.T) {
	two := "type A struct{}\ntype B struct{}\n\nfunc (B) Routes() chi.Router {\n\ts := chi.NewRouter()\n\ts.Get(\"/users\", h)\n\treturn s\n}\n\nfunc (A) Routes() http.Handler {\n\tr := chi.NewRouter()\n\tr.Get(\"/health\", h)\n\tr.Mount(\"/api\", B{}.Routes())\n\treturn r\n}\n\nfunc Router() http.Handler { return A{}.Routes() }\n"
	one := "type B struct{}\n\nfunc (B) Routes() chi.Router {\n\ts := chi.NewRouter()\n\ts.Get(\"/users\", h)\n\treturn s\n}\n\nfunc Router() http.Handler {\n\tr := chi.NewRouter()\n\tr.Get(\"/health\", h)\n\tr.Mount(\"/api\", B{}.Routes())\n\treturn r\n}\n"
	serve := "\nfunc main() { http.ListenAndServe(\":0\", Router()) }\n"
	cases := []struct{ name, body, want string }{
		{"method name declared twice", two, ""},
		{"method name declared once", one, "GET /health"},
		{"a mounted slice element is not returned", "func Router() http.Handler {\n\tr := chi.NewRouter()\n\tr.Get(\"/health\", h)\n\ta := chi.NewRouter()\n\ta.Get(\"/users\", h)\n\tfor _, s := range []chi.Router{a} {\n\t\tr.Mount(\"/x\", s)\n\t}\n\treturn r\n}\n", "GET /health"},
	}
	for _, c := range cases {
		if got := endpointNames(modRun(file("app.go", chiHead+c.body+serve))); got != c.want {
			t.Errorf("%s: endpoints %q, want %q", c.name, got, c.want)
		}
	}
}

// A function of a dot-imported analysed package is not read.
func TestDotImportedConstructorIsNotTraced(t *testing.T) {
	lib := file("lib/lib.go", "package lib\n\nimport (\n\t\"net/http\"\n\n\t\"github.com/go-chi/chi/v5\"\n)\n\nfunc h(w http.ResponseWriter, r *http.Request) {}\n\nfunc NewRouter() chi.Router {\n\tr := chi.NewRouter()\n\tr.Get(\"/users\", h)\n\treturn r\n}\n")
	use := func(ctor string) SourceFile {
		return file("app/app.go", "package app\n\nimport (\n\t\"net/http\"\n\n\t\"github.com/go-chi/chi/v5\"\n\t. \"example.com/m/lib\"\n)\n\nfunc h(w http.ResponseWriter, r *http.Request) {}\n\nfunc NewSub() chi.Router { return chi.NewRouter() }\n\nfunc Router() http.Handler {\n\tr := chi.NewRouter()\n\tr.Get(\"/health\", h)\n\tr.Mount(\"/x\", "+ctor+")\n\t_ = NewRouter\n\treturn r\n}\n\nfunc main() { http.ListenAndServe(\":0\", Router()) }\n")
	}
	if got := endpointNames(modRun(lib, use("NewRouter()"))); got != "GET /health" {
		t.Errorf("dot-imported constructor: endpoints %q", got)
	}
	if got := endpointNames(modRun(lib, use("NewSub()"))); !strings.Contains(got, "GET /health") {
		t.Errorf("local constructor: endpoints %q", got)
	}
}

// The Run / Start of a gin or echo engine serves it.
func TestEngineRunServesIt(t *testing.T) {
	head := "package app\n\nimport (\n\t\"net/http\"\n\n\t\"github.com/gin-gonic/gin\"\n)\n\nfunc h(c *gin.Context) {}\n\nfunc plug() http.Handler { return nil }\n\nfunc Mux(f func() http.Handler) http.Handler {\n\tm := http.NewServeMux()\n\tm.Handle(\"/api/\", http.StripPrefix(\"/api\", f()))\n\treturn m\n}\n\n"
	served := head + "func Serve() {\n\tr := gin.New()\n\tr.GET(\"/health\", h)\n\tr.Run(\":8080\")\n}\n"
	notServed := head + "func Serve() {\n\tr := gin.New()\n\tr.GET(\"/health\", h)\n}\n"
	if got := endpointNames(modRun(file("app.go", served))); got != "GET /health" {
		t.Errorf("Run: endpoints %q", got)
	}
	if got := endpointNames(modRun(file("app.go", notServed))); got != "" {
		t.Errorf("no Run: endpoints %q", got)
	}
}

// Several handlers for one method and path, and a chi Handle next to a method route.
func TestDuplicateRegistrationsAreHeuristic(t *testing.T) {
	cases := []struct{ name, body, want string }{
		{"two sites", "func Router() http.Handler {\n\tr := chi.NewRouter()\n\tif len(\"x\") > 0 {\n\t\tr.Get(\"/x\", h)\n\t} else {\n\t\tr.Get(\"/x\", g)\n\t}\n\treturn r\n}\n\nfunc g(w http.ResponseWriter, r *http.Request) {}\n",
			"GET /x -> app.g [heuristic]; GET /x -> app.h [heuristic]"},
		{"different methods", "func Router() http.Handler {\n\tr := chi.NewRouter()\n\tr.Get(\"/x\", h)\n\tr.Post(\"/x\", h)\n\treturn r\n}\n", "GET /x -> app.h [verified]; POST /x -> app.h [verified]"},
		{"Handle before a method route", "func Router() http.Handler {\n\tr := chi.NewRouter()\n\tr.HandleFunc(\"/x\", h)\n\tr.Post(\"/x\", h)\n\treturn r\n}\n", "* /x -> app.h [heuristic]; POST /x -> app.h [verified]"},
		{"Handle after a method route", "func Router() http.Handler {\n\tr := chi.NewRouter()\n\tr.Get(\"/x\", h)\n\tr.HandleFunc(\"/x\", h)\n\treturn r\n}\n", "* /x -> app.h [heuristic]; GET /x -> app.h [heuristic]"},
		{"Handle alone", "func Router() http.Handler {\n\tr := chi.NewRouter()\n\tr.HandleFunc(\"/x\", h)\n\treturn r\n}\n", "* /x -> app.h [verified]"},
	}
	for _, c := range cases {
		if got := routeEdges(modRun(file("app.go", chiHead+c.body))); got != c.want {
			t.Errorf("%s: edges %q, want %q", c.name, got, c.want)
		}
	}
}

// A TestMain that can finish before m.Run leaves the tests of its directory as functions.
func TestTestMainExitBeforeRun(t *testing.T) {
	test := func(main string) []SourceFile {
		return []SourceFile{
			file("s/s.go", "package s\n\nfunc F() int { return 1 }\n"),
			file("s/s_test.go", "package s\n\nimport (\n\t\"os\"\n\t\"testing\"\n)\n\n"+main+"\nfunc TestF(t *testing.T) { _ = F() }\n"),
			file("o/o.go", "package o\n"),
			file("o/o_test.go", "package o\n\nimport \"testing\"\n\nfunc TestO(t *testing.T) {}\n"),
		}
	}
	cases := []struct{ name, main, want string }{
		{"env gate", "func TestMain(m *testing.M) {\n\tif os.Getenv(\"X\") == \"\" {\n\t\tos.Exit(0)\n\t}\n\tos.Exit(m.Run())\n}\n", "o.TestO"},
		{"return in a branch", "func TestMain(m *testing.M) {\n\tif testing.Short() {\n\t\treturn\n\t}\n\tos.Exit(m.Run())\n}\n", "o.TestO"},
		{"Run under a condition", "func TestMain(m *testing.M) {\n\tif os.Getenv(\"X\") != \"\" {\n\t\tos.Exit(m.Run())\n\t}\n}\n", "o.TestO"},
		{"plain", "func TestMain(m *testing.M) {\n\tos.Exit(m.Run())\n}\n", "o.TestO; s.TestF"},
		{"code first", "func TestMain(m *testing.M) {\n\tcode := m.Run()\n\tos.Exit(code)\n}\n", "o.TestO; s.TestF"},
		{"m handed on", "func run(m *testing.M) int { return m.Run() }\n\nfunc TestMain(m *testing.M) {\n\tos.Exit(run(m))\n}\n", "o.TestO; s.TestF"},
	}
	for _, c := range cases {
		if got := testNames(modRun(test(c.main)...)); got != c.want {
			t.Errorf("%s: tests %q, want %q", c.name, got, c.want)
		}
	}
}
