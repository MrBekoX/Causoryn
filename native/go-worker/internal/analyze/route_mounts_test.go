package analyze

import (
	"sort"
	"strings"
	"testing"
)

const (
	httpHead = "package app\n\nimport \"net/http\"\n\nfunc h(w http.ResponseWriter, r *http.Request) {}\n\n"
	chiHead  = "package app\n\nimport (\n\t\"net/http\"\n\n\t\"github.com/go-chi/chi/v5\"\n)\n\nfunc h(w http.ResponseWriter, r *http.Request) {}\n\n"
)

func modRun(files ...SourceFile) Result {
	return AnalyzeWithModules(files, []ModuleFile{{RelativePath: "go.mod", Content: "module example.com/m\n\ngo 1.26\n"}}, 0)
}

// A router that http.StripPrefix serves (directly, through a local, a package variable,
// the result of a function, a parameter, a strip middleware) is not a root, whatever its
// framework: its registrations carry no Endpoint.
func TestStripPrefixRouters(t *testing.T) {
	strip := "func strip(prefix string) func(http.Handler) http.Handler {\n\treturn func(next http.Handler) http.Handler { return http.StripPrefix(prefix, next) }\n}\n\n"
	cases := []struct {
		name  string
		files []SourceFile
		want  string
	}{
		{"local sub-mux", []SourceFile{file("app.go", httpHead+"func Handler() http.Handler {\n\tapi := http.NewServeMux()\n\tapi.HandleFunc(\"/users\", h)\n\tmux := http.NewServeMux()\n\tmux.Handle(\"/api/\", http.StripPrefix(\"/api\", api))\n\treturn mux\n}\n")}, "* /api/"},
		{"wrapped by a call", []SourceFile{file("app.go", httpHead+"func wrap(x http.Handler) http.Handler { return x }\n\nfunc Handler() http.Handler {\n\tapi := http.NewServeMux()\n\tapi.HandleFunc(\"/users\", h)\n\tmux := http.NewServeMux()\n\tmux.Handle(\"/api/\", http.StripPrefix(\"/api\", wrap(api)))\n\treturn mux\n}\n")}, "* /api/"},
		{"alias", []SourceFile{file("app.go", httpHead+"func Handler() http.Handler {\n\tapi := http.NewServeMux()\n\tapi.HandleFunc(\"/users\", h)\n\tvar x http.Handler = api\n\tmux := http.NewServeMux()\n\tmux.Handle(\"/api/\", http.StripPrefix(\"/api\", x))\n\treturn mux\n}\n")}, "* /api/"},
		{"package variable", []SourceFile{file("app.go", httpHead+"var api = http.NewServeMux()\n\nfunc init() { api.HandleFunc(\"/users\", h) }\n\nfunc Handler() http.Handler {\n\tmux := http.NewServeMux()\n\tmux.Handle(\"/api/\", http.StripPrefix(\"/api\", api))\n\treturn mux\n}\n")}, "* /api/"},
		{"function result", []SourceFile{file("app.go", httpHead+"func build() *http.ServeMux {\n\tm := http.NewServeMux()\n\tm.HandleFunc(\"/users\", h)\n\treturn m\n}\n\nfunc api() http.Handler { return build() }\n\nfunc Handler() http.Handler {\n\tmux := http.NewServeMux()\n\tmux.Handle(\"/api/\", http.StripPrefix(\"/api\", api()))\n\treturn mux\n}\n")}, "* /api/"},
		{"router parameter of a helper", []SourceFile{file("app.go", httpHead+"func reg(m *http.ServeMux) { m.HandleFunc(\"/users\", h) }\n\nfunc Handler() http.Handler {\n\tapi := http.NewServeMux()\n\treg(api)\n\tmux := http.NewServeMux()\n\tmux.Handle(\"/api/\", http.StripPrefix(\"/api\", api))\n\treturn mux\n}\n")}, "* /api/"},
		{"parameter at another position stays a root", []SourceFile{file("app.go", httpHead+"func reg(m *http.ServeMux, other *http.ServeMux) { m.HandleFunc(\"/users\", h) }\n\nfunc Handler() http.Handler {\n\tapi := http.NewServeMux()\n\tmux := http.NewServeMux()\n\treg(mux, api)\n\tmux.Handle(\"/api/\", http.StripPrefix(\"/api\", api))\n\treturn mux\n}\n")}, "* /api/; * /users"},
		{"mount helper that strips", []SourceFile{file("app.go", httpHead+"func mountAt(mux *http.ServeMux, p string, x http.Handler) {\n\tmux.Handle(p+\"/\", http.StripPrefix(p, x))\n}\n\nfunc Handler() http.Handler {\n\tapi := http.NewServeMux()\n\tapi.HandleFunc(\"/users\", h)\n\tmux := http.NewServeMux()\n\tmountAt(mux, \"/api\", api)\n\treturn mux\n}\n")}, ""},
		{"gin engine", []SourceFile{file("app.go", "package app\n\nimport (\n\t\"net/http\"\n\n\t\"github.com/gin-gonic/gin\"\n)\n\nfunc h(c *gin.Context) {}\n\nfunc Handler() http.Handler {\n\tr := gin.New()\n\tr.GET(\"/users\", h)\n\tmux := http.NewServeMux()\n\tmux.Handle(\"/api/\", http.StripPrefix(\"/api\", r))\n\treturn mux\n}\n")}, "* /api/"},
		{"chi router of a function", []SourceFile{file("app.go", chiHead+"func api() chi.Router {\n\tr := chi.NewRouter()\n\tr.Get(\"/users\", h)\n\treturn r\n}\n\nfunc Handler() http.Handler {\n\tmux := http.NewServeMux()\n\tmux.Handle(\"/api/\", http.StripPrefix(\"/api\", api()))\n\treturn mux\n}\n")}, "* /api/"},
		{"strip middleware through Use", []SourceFile{file("app.go", chiHead+strip+"func Handler() http.Handler {\n\tr := chi.NewRouter()\n\tr.Use(strip(\"/api\"))\n\tr.Get(\"/users\", h)\n\treturn r\n}\n")}, ""},
		{"strip middleware applied to a mux", []SourceFile{file("app.go", httpHead+strip+"func Handler() http.Handler {\n\tapi := http.NewServeMux()\n\tapi.HandleFunc(\"/users\", h)\n\tmux := http.NewServeMux()\n\tmux.Handle(\"/api/\", strip(\"/api\")(api))\n\treturn mux\n}\n")}, "* /api/"},
		{"sub-mux without StripPrefix is read", []SourceFile{file("app.go", httpHead+"func Handler() http.Handler {\n\tapi := http.NewServeMux()\n\tapi.HandleFunc(\"/api/users\", h)\n\tmux := http.NewServeMux()\n\tmux.Handle(\"/api/\", api)\n\treturn mux\n}\n")}, "* /api/; * /api/users"},
		{"a file server under StripPrefix does not cap the mux", []SourceFile{file("app.go", httpHead+"func reg(mux *http.ServeMux) {\n\tmux.HandleFunc(\"/health\", h)\n\tmux.Handle(\"/static/\", http.StripPrefix(\"/static/\", http.FileServer(http.Dir(\".\"))))\n}\n\nfunc Handler() http.Handler {\n\tmux := http.NewServeMux()\n\treg(mux)\n\treturn mux\n}\n")}, "* /health; * /static/"},
	}
	for _, c := range cases {
		if got := endpointNames(modRun(c.files...)); got != c.want {
			t.Errorf("%s: endpoints %q, want %q", c.name, got, c.want)
		}
	}
}

// A chi or gorilla router that a Mount may place under a prefix the worker does not
// follow is not a root.
func TestMountedRouters(t *testing.T) {
	sub := "func sub() chi.Router {\n\tr := chi.NewRouter()\n\tr.Get(\"/users\", h)\n\treturn r\n}\n\n"
	cases := []struct {
		name  string
		files []SourceFile
		want  string
	}{
		{"wrapped mount", []SourceFile{file("app.go", chiHead+"func guard(x http.Handler) http.Handler { return x }\n\n"+sub+"func Router() chi.Router {\n\tr := chi.NewRouter()\n\tr.Mount(\"/admin\", guard(sub()))\n\treturn r\n}\n")}, ""},
		{"call-valued callee", []SourceFile{file("app.go", chiHead+sub+"func Router() chi.Router {\n\tr := chi.NewRouter()\n\tr.Mount(\"/admin\", mw(\"x\")(sub()))\n\treturn r\n}\n\nfunc mw(s string) func(http.Handler) http.Handler { return nil }\n")}, ""},
		{"return of another function", []SourceFile{file("app.go", chiHead+"func c() chi.Router {\n\tr := chi.NewRouter()\n\tr.Get(\"/users\", h)\n\treturn r\n}\n\nfunc b() chi.Router { return c() }\n\nfunc Router() chi.Router {\n\tr := chi.NewRouter()\n\tr.Mount(\"/x\", b())\n\treturn r\n}\n")}, ""},
		{"exported variable of another package", []SourceFile{
			file("users/users.go", "package users\n\nimport (\n\t\"net/http\"\n\n\t\"github.com/go-chi/chi/v5\"\n)\n\nfunc h(w http.ResponseWriter, r *http.Request) {}\n\nvar Router = chi.NewRouter()\n\nfunc init() { Router.Get(\"/\", h) }\n"),
			file("app/app.go", "package app\n\nimport (\n\t\"github.com/go-chi/chi/v5\"\n\n\t\"example.com/m/users\"\n)\n\nfunc Router() chi.Router {\n\tr := chi.NewRouter()\n\tr.Mount(\"/users\", users.Router)\n\treturn r\n}\n"),
		}, ""},
		{"exported variable used only as a receiver stays a root", []SourceFile{
			file("users/users.go", "package users\n\nimport (\n\t\"net/http\"\n\n\t\"github.com/go-chi/chi/v5\"\n)\n\nfunc h(w http.ResponseWriter, r *http.Request) {}\n\nvar Router = chi.NewRouter()\n\nfunc init() { Router.Get(\"/\", h) }\n"),
			file("app/app.go", "package app\n\nimport \"example.com/m/users\"\n\nfunc init() { users.Router.Get(\"/x\", nil) }\n"),
		}, "GET /"},
		{"untraceable mount caps a returned router", []SourceFile{file("app.go", chiHead+"func mount(r chi.Router, x http.Handler) { r.Mount(\"/x\", x) }\n\nfunc Router() chi.Router {\n\tr := chi.NewRouter()\n\tr.Get(\"/users\", h)\n\treturn r\n}\n")}, ""},
		{"untraceable mount: a router served directly stays a root", []SourceFile{file("app.go", chiHead+"func mount(r chi.Router, x http.Handler) { r.Mount(\"/x\", x) }\n\nfunc main() {\n\tr := chi.NewRouter()\n\tr.Get(\"/users\", h)\n\thttp.ListenAndServe(\":0\", r)\n}\n")}, "GET /users"},
		{"untraceable mount: a Server handler stays a root", []SourceFile{file("app.go", chiHead+"func mount(r chi.Router, x http.Handler) { r.Mount(\"/x\", x) }\n\nfunc main() {\n\tr := chi.NewRouter()\n\tr.Get(\"/users\", h)\n\tsrv := &http.Server{Handler: r}\n\t_ = srv\n}\n")}, "GET /users"},
		{"traceable mounts do not cap", []SourceFile{file("app.go", chiHead+"func Router() chi.Router {\n\tr := chi.NewRouter()\n\tr.Get(\"/users\", h)\n\tr.Handle(\"/m\", http.NotFoundHandler())\n\treturn r\n}\n")}, "* /m; GET /users"},
	}
	for _, c := range cases {
		if got := endpointNames(modRun(c.files...)); got != c.want {
			t.Errorf("%s: endpoints %q, want %q", c.name, got, c.want)
		}
	}
}

// A registration in a _test.go file (a router the test builds) gives no Endpoint.
func TestRoutesInTestFiles(t *testing.T) {
	cases := []struct {
		name  string
		files []SourceFile
		want  string
	}{
		{"gin test router", []SourceFile{file("app.go", ginHead+"func Router() { r := gin.New(); r.GET(\"/real\", h) }\n"), file("app_test.go", "package app\n\nimport (\n\t\"testing\"\n\n\t\"github.com/gin-gonic/gin\"\n)\n\nfunc TestPing(t *testing.T) { r := gin.New(); r.GET(\"/ping\", h) }\n")}, "GET /real"},
		{"http test mux", []SourceFile{file("app.go", httpHead+"func Handler() http.Handler { m := http.NewServeMux(); m.HandleFunc(\"/real\", h); return m }\n"), file("app_test.go", "package app\n\nimport (\n\t\"net/http\"\n\t\"testing\"\n)\n\nfunc TestPing(t *testing.T) { http.HandleFunc(\"/ping\", h) }\n")}, "* /real"},
		{"underscore test file is not a test file", []SourceFile{file("app.go", ginHead+"var router = gin.New()\n"), file("_x_test.go", "package app\n\nfunc init() { router.GET(\"/x\", h) }\n")}, "GET /x"},
		{"file named test_routes.go is built", []SourceFile{file("app.go", ginHead+"var router = gin.New()\n"), file("test_routes.go", "package app\n\nfunc init() { router.GET(\"/x\", h) }\n")}, "GET /x"},
	}
	for _, c := range cases {
		r := modRun(c.files...)
		if got := endpointNames(r); got != c.want {
			t.Errorf("%s: endpoints %q, want %q", c.name, got, c.want)
		}
		if strings.Contains(c.name, "test router") || strings.Contains(c.name, "test mux") {
			if !warned(r, "in a test file") {
				t.Errorf("%s: no warning names the test file (warnings: %q)", c.name, r.Warnings)
			}
		}
	}
}

func TestParseGoModIgnores(t *testing.T) {
	cases := []struct {
		content string
		want    string
	}{
		{"module m\n\ngo 1.26\n\nignore ./legacy\n", "./legacy"},
		{"module m\n\nignore (\n\t./a\n\tb // c\n\t\"./q r\"\n)\nignore x\n", "./a,b,./q r,x"},
		{"module m\n\n// ignore ./no\nignored ./no\nreplace a => ./b\nignore\t./tab\n", "./tab"},
		{"module m\r\n\r\nignore ./crlf\r\n", "./crlf"},
		{"module m\n\nignore (\n)\nignore ./after\n", "./after"},
	}
	for _, c := range cases {
		if got := strings.Join(parseGoModIgnores(c.content), ","); got != c.want {
			t.Errorf("parseGoModIgnores(%q) = %q, want %q", c.content, got, c.want)
		}
	}
}

func TestIgnoreDirectiveSkipsDirectories(t *testing.T) {
	roots := []goModRoot{
		{modulePath: "m", rootDir: ".", ignores: []string{"./legacy", "vendored", "a/b"}},
		{modulePath: "m/sub", rootDir: "sub", ignores: []string{"./old"}},
	}
	cases := map[string]bool{
		"legacy/x_test.go":         true,
		"legacy/deep/x_test.go":    true,
		"pkg/legacy/x_test.go":     false, // ./x is anchored at the module root
		"leg/x_test.go":            false,
		"legacyx/x_test.go":        false, // element wise
		"pkg/vendored/x_test.go":   true,  // x matches an element at any depth
		"vendored/x_test.go":       true,
		"p/a/b/x_test.go":          true,
		"a/x_test.go":              false,
		"x_test.go":                false,
		"sub/old/x_test.go":        true, // the go.mod of sub governs sub
		"sub/legacy/x_test.go":     false,
		"sub/vendored/x_test.go":   false,
		"sub/pkg/old/x_test.go":    false,
		"testdata/x_test.go":       true,
		"pkg/_hidden/x_test.go":    true,
		"sub/old/deeper/x_test.go": true,
	}
	var names []string
	for name := range cases {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		if got := skippedByPackagePattern(name, roots); got != cases[name] {
			t.Errorf("skippedByPackagePattern(%q) = %v, want %v", name, got, cases[name])
		}
	}
}

// A test in a directory that a go.mod `ignore` excludes is a candidate, not a Test.
func TestIgnoredDirectoryTests(t *testing.T) {
	files := []SourceFile{
		file("calc/calc.go", "package calc\n\nfunc Add(a, b int) int { return a + b }\n"),
		file("calc/calc_test.go", "package calc\n\nimport \"testing\"\n\nfunc TestAdd(t *testing.T) { Add(1, 2) }\n"),
		file("legacy/old.go", "package legacy\n\nfunc Sum(a, b int) int { return a + b }\n"),
		file("legacy/old_test.go", "package legacy\n\nimport \"testing\"\n\nfunc TestSum(t *testing.T) { Sum(1, 2) }\n"),
	}
	r := AnalyzeWithModules(files, []ModuleFile{{RelativePath: "go.mod", Content: "module example.com/m\n\ngo 1.26\n\nignore ./legacy\n"}}, 0)
	var tests []string
	for _, n := range r.Nodes {
		if n.Kind == "Test" {
			tests = append(tests, n.QualifiedName)
		}
	}
	if got := strings.Join(tests, ","); got != "calc.TestAdd" {
		t.Errorf("Test nodes %q, want only calc.TestAdd", got)
	}
	for _, e := range r.Edges {
		if e.Kind == "TESTS" && strings.HasPrefix(e.From.RelativePath, "legacy/") {
			t.Errorf("TESTS edge from an ignored directory: %v", e)
		}
	}
}

// A file whose name starts with `_` or `.` is never compiled: a fact from it is at most heuristic.
func TestNeverBuiltFiles(t *testing.T) {
	app := "package app\n\nfunc helper() int { return 1 }\n\nfunc Run() int { return helper() }\n"
	cases := []struct {
		name string
		file string
		want string
	}{
		{"underscore", "_old.go", "heuristic"},
		{"dot", ".old.go", "heuristic"},
		{"only an underscore", "_.go", "heuristic"},
		{"underscore inside", "old_.go", "verified"},
		{"dot inside", "old.v2.go", "verified"},
		{"plain", "old.go", "verified"},
	}
	for _, c := range cases {
		r := Analyze([]SourceFile{file("app/app.go", app), file("app/"+c.file, "package app\n\nfunc other() int { return helper() }\n")}, 0)
		got := ""
		for _, e := range r.Edges {
			if e.Kind == "CALLS" && e.From.RelativePath == "app/"+c.file && e.To.QualifiedName == "app.helper" {
				got = e.Resolution
				if e.Resolution == "heuristic" && (e.Ambiguity == nil || !strings.Contains(e.Ambiguity.Reason, "never compiled")) {
					t.Errorf("%s: heuristic without the reason: %v", c.name, e.Ambiguity)
				}
			}
		}
		if got != c.want {
			t.Errorf("%s (%s): CALLS resolution %q, want %q", c.name, c.file, got, c.want)
		}
	}
}
