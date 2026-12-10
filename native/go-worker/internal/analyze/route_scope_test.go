package analyze

import (
	"sort"
	"strings"
	"testing"
)

const ginHead = "package app\n\nimport \"github.com/gin-gonic/gin\"\n\nfunc h(c *gin.Context) {}\n\n"

// endpointNames — the "METHOD path" of every Endpoint node, sorted.
func endpointNames(r Result) string {
	var out []string
	for _, n := range r.Nodes {
		if n.Kind == "Endpoint" {
			out = append(out, n.QualifiedName)
		}
	}
	sort.Strings(out)
	return strings.Join(out, "; ")
}

func warned(r Result, part string) bool {
	for _, w := range r.Warnings {
		if strings.Contains(w, part) {
			return true
		}
	}
	return false
}

func TestPackageLevelRouterVariable(t *testing.T) {
	cases := []struct {
		name  string
		files []SourceFile
		want  string
	}{
		{"init registration", []SourceFile{file("app.go", ginHead+"var router = gin.Default()\n\nfunc init() { router.GET(\"/ping\", h) }\n")}, "GET /ping"},
		{"another file of the package", []SourceFile{
			file("app.go", ginHead+"var router = gin.New()\n"),
			file("routes.go", "package app\n\nfunc init() { router.POST(\"/a\", h) }\n"),
		}, "POST /a"},
		{"package group", []SourceFile{file("app.go", ginHead+"var router = gin.New()\nvar api = router.Group(\"/api\")\n\nfunc init() { api.GET(\"/u\", h) }\n")}, "GET /api/u"},
		{"reassigned in init", []SourceFile{file("app.go", ginHead+"var router = gin.New()\n\nfunc init() { router = gin.Default(); router.GET(\"/x\", h) }\n")}, ""},
		{"address taken", []SourceFile{file("app.go", ginHead+"var router = gin.New()\n\nfunc swap(p **gin.Engine) {}\n\nfunc init() { swap(&router); router.GET(\"/x\", h) }\n")}, ""},
		{"assigned in a closure", []SourceFile{file("app.go", ginHead+"var router = gin.New()\n\nfunc init() { func() { router = nil }(); router.GET(\"/x\", h) }\n")}, ""},
		{"local shadows", []SourceFile{file("app.go", ginHead+"var router = gin.New()\n\nfunc other(router *int) { router.GET(\"/x\", h) }\n")}, ""},
		{"gated var, ungated registration", []SourceFile{
			file("v_linux.go", ginHead+"var router = gin.New()\n"),
			file("r.go", "package app\n\nfunc init() { router.GET(\"/x\", h) }\n"),
		}, "GET /x"},
		{"same gate", []SourceFile{
			file("v_linux.go", ginHead+"var router = gin.New()\n"),
			file("r_linux.go", "package app\n\nfunc init() { router.GET(\"/x\", h) }\n"),
		}, "GET /x"},
		{"competing declarations", []SourceFile{
			file("v_linux.go", ginHead+"var router = gin.New()\n"),
			file("v_other.go", "//go:build !linux\n\npackage app\n\nimport \"github.com/gin-gonic/gin\"\n\nvar router = gin.Default()\n"),
			file("r.go", "package app\n\nfunc init() { router.GET(\"/x\", h) }\n"),
		}, ""},
		{"not a constructor", []SourceFile{file("app.go", ginHead+"type store struct{}\n\nfunc (store) GET(string, func(*gin.Context)) {}\n\nvar router = store{}\n\nfunc init() { router.GET(\"/x\", h) }\n")}, ""},
		{"chi mounted elsewhere", []SourceFile{file("app.go", "package app\n\nimport (\n\t\"net/http\"\n\n\t\"github.com/go-chi/chi/v5\"\n)\n\nfunc h(w http.ResponseWriter, r *http.Request) {}\n\nvar sub = chi.NewRouter()\n\nfunc init() { sub.Get(\"/x\", h) }\n\nfunc Router() chi.Router {\n\tr := chi.NewRouter()\n\tr.Mount(\"/m\", sub)\n\treturn r\n}\n")}, ""},
		{"chi returned", []SourceFile{file("app.go", "package app\n\nimport (\n\t\"net/http\"\n\n\t\"github.com/go-chi/chi/v5\"\n)\n\nfunc h(w http.ResponseWriter, r *http.Request) {}\n\nvar rt = chi.NewRouter()\n\nfunc init() { rt.Get(\"/x\", h) }\n\nfunc Router() chi.Router { return rt }\n")}, "GET /x"},
	}
	for _, c := range cases {
		if got := endpointNames(gateRun(c.files...)); got != c.want {
			t.Errorf("%s: endpoints %q, want %q", c.name, got, c.want)
		}
	}
}

func TestRouterGroupHelpers(t *testing.T) {
	head := ginHead + "func reg(g *gin.RouterGroup) { g.GET(\"/x\", h) }\n\n"
	cases := []struct {
		name  string
		files []SourceFile
		want  string
		warn  string
	}{
		{"two call sites", []SourceFile{file("app.go", head+"func Router() {\n\tr := gin.New()\n\treg(r.Group(\"/p\"))\n\treg(r.Group(\"/q\"))\n}\n")}, "GET /p/x; GET /q/x", ""},
		{"root argument", []SourceFile{file("app.go", ginHead+"func reg(r gin.IRouter) { r.GET(\"/x\", h) }\n\nfunc Router() {\n\tr := gin.New()\n\treg(r)\n}\n")}, "GET /x", ""},
		{"no call site", []SourceFile{file("app.go", head)}, "", "has no call site"},
		{"used as a value", []SourceFile{file("app.go", head+"func Router() {\n\tr := gin.New()\n\treg(r.Group(\"/p\"))\n\tf := reg\n\t_ = f\n}\n")}, "", "used as a value"},
		{"parameter reassigned", []SourceFile{file("app.go", ginHead+"func reg(g *gin.RouterGroup) {\n\tg = g.Group(\"/in\")\n\tg.GET(\"/x\", h)\n}\n\nfunc Router() {\n\tr := gin.New()\n\treg(r.Group(\"/p\"))\n}\n")}, "", ""},
		{"parameter stored", []SourceFile{file("app.go", ginHead+"var kept *gin.RouterGroup\n\nfunc reg(g *gin.RouterGroup) {\n\tg.GET(\"/x\", h)\n\tkept = g\n}\n\nfunc Router() {\n\tr := gin.New()\n\treg(r.Group(\"/p\"))\n}\n")}, "", "not read"},
		{"unreadable prefix", []SourceFile{file("app.go", head+"func Router(p string) {\n\tr := gin.New()\n\treg(r.Group(p))\n}\n")}, "", "no prefix that is read"},
		{"direct recursion", []SourceFile{file("app.go", ginHead+"func reg(g *gin.RouterGroup, n int) {\n\tg.GET(\"/x\", h)\n\tif n > 0 {\n\t\treg(g.Group(\"/n\"), n-1)\n\t}\n}\n\nfunc Router() {\n\tr := gin.New()\n\treg(r.Group(\"/p\"), 1)\n}\n")}, "", "calls itself"},
		{"chain of two", []SourceFile{file("app.go", ginHead+"func outer(g *gin.RouterGroup) {\n\tg.GET(\"/o\", h)\n\tinner(g.Group(\"/in\"))\n}\n\nfunc inner(g *gin.RouterGroup) { g.GET(\"/i\", h) }\n\nfunc Router() {\n\tr := gin.New()\n\touter(r.Group(\"/api\"))\n}\n")}, "GET /api/in/i; GET /api/o", ""},
		{"another package", []SourceFile{
			file("app/app.go", "package app\n\nimport (\n\t\"github.com/gin-gonic/gin\"\n\n\t\"example.com/m/routes\"\n)\n\nfunc Router() {\n\tr := gin.New()\n\troutes.Register(r.Group(\"/api\"))\n}\n"),
			file("routes/routes.go", "package routes\n\nimport \"github.com/gin-gonic/gin\"\n\nfunc list(c *gin.Context) {}\n\nfunc Register(g *gin.RouterGroup) { g.GET(\"/users\", list) }\n"),
		}, "GET /api/users", ""},
		{"method helper", []SourceFile{file("app.go", ginHead+"type srv struct{}\n\nfunc (srv) reg(g *gin.RouterGroup) { g.GET(\"/x\", h) }\n\nfunc Router() {\n\tr := gin.New()\n\tsrv{}.reg(r.Group(\"/p\"))\n}\n")}, "", ""},
		{"call site in a test file", []SourceFile{
			file("app.go", head+"func Router() {\n\tr := gin.New()\n\treg(r.Group(\"/p\"))\n}\n"),
			file("app_test.go", "package app\n\nimport (\n\t\"testing\"\n\n\t\"github.com/gin-gonic/gin\"\n)\n\nfunc TestReg(t *testing.T) { reg(gin.New().Group(\"/t\")) }\n"),
		}, "", "test file"},
		{"call site in a platform file", []SourceFile{
			file("app.go", head+"func Router() {\n\tr := gin.New()\n\treg(r.Group(\"/p\"))\n\tplat(r)\n}\n"),
			file("p_linux.go", "package app\n\nimport \"github.com/gin-gonic/gin\"\n\nfunc plat(r *gin.Engine) { reg(r.Group(\"/lin\")) }\n"),
		}, "GET /lin/x; GET /p/x", ""},
		{"inside a function literal", []SourceFile{file("app.go", ginHead+"func reg(g *gin.RouterGroup) {\n\tfunc() { g.GET(\"/x\", h) }()\n}\n\nfunc Router() {\n\tr := gin.New()\n\treg(r.Group(\"/p\"))\n}\n")}, "", "nested function literal"},
	}
	for _, c := range cases {
		files := c.files
		r := AnalyzeWithModules(files, []ModuleFile{{RelativePath: "go.mod", Content: "module example.com/m\n\ngo 1.26\n"}}, 0)
		if got := endpointNames(r); got != c.want {
			t.Errorf("%s: endpoints %q, want %q", c.name, got, c.want)
		}
		if c.warn != "" && !warned(r, c.warn) {
			t.Errorf("%s: no warning mentions %q (warnings: %q)", c.name, c.warn, r.Warnings)
		}
	}
}

// routeResolutions — "METHOD path:resolution" of every ROUTES_TO edge, sorted.
func routeResolutions(r Result) string {
	var out []string
	for _, e := range r.Edges {
		if e.Kind == "ROUTES_TO" {
			out = append(out, e.From.QualifiedName+":"+e.Resolution)
		}
	}
	sort.Strings(out)
	return strings.Join(out, "; ")
}

// A route that exists only under a build constraint keeps its Endpoint, but its
// ROUTES_TO is at most heuristic: on the registration file, on the file of the router
// it uses (a package variable) and on every helper call site that leads to it.
func TestGatedRoutes(t *testing.T) {
	const dbg = "//go:build debug\n\npackage app\n\n"
	cases := []struct {
		name  string
		files []SourceFile
		want  string
	}{
		{"ungated", []SourceFile{file("app.go", ginHead+"var router = gin.New()\n\nfunc init() { router.GET(\"/x\", h) }\n")}, "GET /x:verified"},
		{"registration in a tagged file", []SourceFile{
			file("app.go", ginHead+"var router = gin.New()\n"),
			file("debug.go", dbg+"func init() { router.GET(\"/debug\", h) }\n"),
		}, "GET /debug:heuristic"},
		{"two platform files", []SourceFile{
			file("app.go", ginHead),
			file("s_windows.go", "package app\n\nimport \"github.com/gin-gonic/gin\"\n\nfunc setup() { r := gin.New(); r.GET(\"/win\", h) }\n"),
			file("s_other.go", "//go:build !windows\n\npackage app\n\nimport \"github.com/gin-gonic/gin\"\n\nfunc setup() { r := gin.New(); r.GET(\"/other\", h) }\n"),
		}, "GET /other:heuristic; GET /win:heuristic"},
		{"router declared in a tagged file", []SourceFile{
			file("v.go", dbg+"import \"github.com/gin-gonic/gin\"\n\nvar router = gin.New()\n"),
			file("app.go", ginHead+"func init() { router.GET(\"/x\", h) }\n"),
		}, "GET /x:heuristic"},
		{"group of a tagged router", []SourceFile{
			file("v.go", dbg+"import \"github.com/gin-gonic/gin\"\n\nvar router = gin.New()\n"),
			file("app.go", ginHead+"var api = router.Group(\"/api\")\n\nfunc init() { api.GET(\"/x\", h) }\n"),
		}, "GET /api/x:heuristic"},
		{"helper call site in a tagged file", []SourceFile{
			file("app.go", ginHead+"func reg(g *gin.RouterGroup) { g.GET(\"/x\", h) }\n"),
			file("c.go", dbg+"import \"github.com/gin-gonic/gin\"\n\nfunc plat() { reg(gin.New().Group(\"/p\")) }\n"),
		}, "GET /p/x:heuristic"},
		{"helper chain with one tagged call site", []SourceFile{
			file("app.go", ginHead+"func reg(g *gin.RouterGroup) { g.GET(\"/x\", h) }\n\nfunc Router() {\n\tr := gin.New()\n\treg(r.Group(\"/a\"))\n\tplat(r)\n}\n"),
			file("p_linux.go", "package app\n\nimport \"github.com/gin-gonic/gin\"\n\nfunc plat(r *gin.Engine) { reg(r.Group(\"/lin\")) }\n"),
		}, "GET /a/x:verified; GET /lin/x:heuristic"},
		{"helper in a tagged file: the call is not resolved with certainty, capped", []SourceFile{
			file("h.go", dbg+"import \"github.com/gin-gonic/gin\"\n\nfunc reg(g *gin.RouterGroup) { g.GET(\"/x\", func2) }\n\nfunc func2(c *gin.Context) {}\n"),
			file("app.go", "package app\n\nimport \"github.com/gin-gonic/gin\"\n\nfunc Router() { reg(gin.New().Group(\"/p\")) }\n"),
		}, ""},
		{"go1.N term the go.mod line makes true", []SourceFile{
			file("app.go", "//go:build go1.21\n\n"+ginHead+"func init() { r := gin.New(); r.GET(\"/x\", h) }\n"),
		}, "GET /x:verified"},
	}
	for _, c := range cases {
		r := AnalyzeWithModules(c.files, []ModuleFile{{RelativePath: "go.mod", Content: "module example.com/m\n\ngo 1.26\n"}}, 0)
		if got := routeResolutions(r); got != c.want {
			t.Errorf("%s: routes %q, want %q", c.name, got, c.want)
		}
	}
}
