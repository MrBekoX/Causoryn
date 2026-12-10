package analyze

import "testing"

const inHouseServer = "type Server struct {\n\tapp  http.Handler\n\tbase string\n}\n\nfunc NewServer(app http.Handler, base string) *Server { return &Server{app, base} }\n\nfunc (s *Server) Handler() http.Handler {\n\tm := http.NewServeMux()\n\tm.Handle(s.base+\"/\", http.StripPrefix(s.base, s.app))\n\treturn m\n}\n\n"

// The Run / Start rule reads the engine that the method is called on, not what the receiver's
// constructor was given: an in-house server that serves the engine below a base path is no
// engine.
func TestRunReceiverIgnoresConstructorArguments(t *testing.T) {
	ginHead := "package app\n\nimport (\n\t\"net/http\"\n\n\t\"github.com/gin-gonic/gin\"\n)\n\nfunc h(c *gin.Context) {}\n\nfunc New() *gin.Engine {\n\tr := gin.New()\n\tr.GET(\"/users\", h)\n\treturn r\n}\n\n" + inHouseServer
	cases := []struct{ name, body, want string }{
		{"in-house Start, local", "func (s *Server) Start() error { return http.ListenAndServe(\":0\", s.Handler()) }\n\nfunc main() {\n\tsrv := NewServer(New(), \"/api\")\n\tsrv.Start()\n}\n", ""},
		{"in-house Run, call chain", "func (s *Server) Run() error { return http.ListenAndServe(\":0\", s.Handler()) }\n\nfunc main() { NewServer(New(), \"/api\").Run() }\n", ""},
		{"in-house Start, helper parameter", "func (s *Server) Start() error { return http.ListenAndServe(\":0\", s.Handler()) }\n\nfunc serve(s *Server) { s.Start() }\n\nfunc main() { serve(NewServer(New(), \"/api\")) }\n", ""},
		{"in-house constructor that wraps", "func wrap(r *gin.Engine, base string) *Server { return NewServer(r, base) }\n\nfunc (s *Server) Run() error { return http.ListenAndServe(\":0\", s.Handler()) }\n\nfunc Build() *Server { return wrap(New(), \"/api\") }\n\nfunc main() { Build().Run() }\n", ""},
		{"the engine itself", "func main() {\n\te := New()\n\te.Run(\":0\")\n}\n", "GET /users"},
	}
	for _, c := range cases {
		if got := endpointNames(modRun(file("app.go", ginHead+c.body))); got != c.want {
			t.Errorf("%s: endpoints %q, want %q", c.name, got, c.want)
		}
	}
	// echo v5: only a StartConfig serves the second argument.
	echoHead := "package app\n\nimport (\n\t\"context\"\n\t\"net/http\"\n\n\t\"github.com/labstack/echo/v5\"\n)\n\nfunc h(c *echo.Context) error { return nil }\n\nfunc New() *echo.Echo {\n\te := echo.New()\n\te.GET(\"/users\", h)\n\treturn e\n}\n\n" + inHouseServer
	echoCases := []struct{ name, body, want string }{
		{"in-house Start(ctx, h) in a file that imports echo v5", "func (s *Server) Start(ctx context.Context, h http.Handler) error { s.app = h; return http.ListenAndServe(\":0\", s.Handler()) }\n\nfunc main() {\n\tsrv := NewServer(nil, \"/api\")\n\tsrv.Start(context.Background(), New())\n}\n", ""},
		{"StartConfig literal", "func main() {\n\tsc := echo.StartConfig{Address: \":0\"}\n\tsc.Start(context.Background(), New())\n}\n", "GET /users"},
		{"StartConfig variable declaration", "func main() {\n\tvar sc echo.StartConfig\n\tsc.Start(context.Background(), New())\n}\n", "GET /users"},
	}
	for _, c := range echoCases {
		if got := endpointNames(modRun(file("app.go", echoHead+c.body))); got != c.want {
			t.Errorf("%s: endpoints %q, want %q", c.name, got, c.want)
		}
	}
}

// A method of a library value is none of ours: it does not give the only method of that name
// the served exemption.
func TestLibraryMethodIsNotServedName(t *testing.T) {
	head := "package app\n\nimport (\n\t\"net/http\"\n\n\t\"github.com/go-chi/chi/v5\"\n\t\"github.com/go-chi/chi/v5/middleware\"\n)\n\nfunc h(w http.ResponseWriter, r *http.Request) {}\n\ntype API struct{}\n\nfunc (API) Handler() http.Handler {\n\tr := chi.NewRouter()\n\tr.Get(\"/\", h)\n\treturn r\n}\n\ntype Server struct {\n\tusers http.Handler\n\tcomp  *middleware.Compressor\n}\n\nvar shared = middleware.NewCompressor(5)\n\nfunc lib() *middleware.Compressor { return middleware.NewCompressor(5) }\n\nfunc wrap(c *middleware.Compressor, x http.Handler) http.Handler { return c.Handler(x) }\n\nfunc (s *Server) Routes() http.Handler {\n\tr := chi.NewRouter()\n\tr.Get(\"/healthz\", h)\n\tr.Mount(\"/users\", s.users)\n"
	tail := "}\n\nfunc main() {\n\tsrv := &Server{users: API{}.Handler()}\n\thttp.ListenAndServe(\":0\", srv.Routes())\n}\n"
	cases := []struct{ name, ret, want string }{
		{"call chain on a library constructor", "\treturn middleware.NewCompressor(5).Handler(r)\n", "GET /healthz"},
		{"local from a library", "\tc := middleware.NewCompressor(5)\n\treturn c.Handler(r)\n", "GET /healthz"},
		{"package variable from a library", "\treturn shared.Handler(r)\n", "GET /healthz"},
		{"struct field of a library type", "\treturn s.comp.Handler(r)\n", "GET /healthz"},
		{"function returning a library type", "\treturn lib().Handler(r)\n", "GET /healthz"},
		{"parameter of a library type", "\treturn wrap(middleware.NewCompressor(5), r)\n", "GET /healthz"},
		{"no wrapper", "\treturn r\n", "GET /healthz"},
	}
	for _, c := range cases {
		if got := endpointNames(modRun(file("app.go", head+c.ret+tail))); got != c.want {
			t.Errorf("%s: endpoints %q, want %q", c.name, got, c.want)
		}
	}
}

// Helpers that take the engine itself register on whichever engine they are called with: the
// same method and path from two call sites is a duplicate.
func TestRootParameterHelpersAreDuplicates(t *testing.T) {
	head := "package app\n\nimport \"github.com/gin-gonic/gin\"\n\nfunc a(c *gin.Context) {}\nfunc b(c *gin.Context) {}\n\n"
	regA := "func regA(r *gin.Engine) { r.GET(\"/users\", a) }\n"
	regB := "func regB(r *gin.Engine) { r.GET(\"/users\", b) }\n"
	regP := "func regP(r *gin.Engine) { r.POST(\"/users\", b) }\n"
	cases := []struct{ name, body, want string }{
		{"two helpers, one path", regA + regB + "func New() *gin.Engine {\n\tr := gin.New()\n\tif len(\"x\") > 0 {\n\t\tregA(r)\n\t} else {\n\t\tregB(r)\n\t}\n\treturn r\n}\n", "GET /users -> app.a [heuristic]; GET /users -> app.b [heuristic]"},
		{"two helpers, two verbs", regA + regP + "func New() *gin.Engine {\n\tr := gin.New()\n\tregA(r)\n\tregP(r)\n\treturn r\n}\n", "GET /users -> app.a [verified]; POST /users -> app.b [verified]"},
		{"one helper, one site", regA + "func New() *gin.Engine {\n\tr := gin.New()\n\tregA(r)\n\treturn r\n}\n", "GET /users -> app.a [verified]"},
		{"helper and inline", regA + "func New() *gin.Engine {\n\tr := gin.New()\n\tif len(\"x\") > 0 {\n\t\tregA(r)\n\t} else {\n\t\tr.GET(\"/users\", b)\n\t}\n\treturn r\n}\n", "GET /users -> app.a [heuristic]; GET /users -> app.b [heuristic]"},
	}
	for _, c := range cases {
		if got := routeEdges(modRun(file("app.go", head+c.body))); got != c.want {
			t.Errorf("%s: edges %q, want %q", c.name, got, c.want)
		}
	}
}

// A TestMain whose m.Run is behind a helper or an immediately called literal keeps its tests;
// a gate before the helper, or m.Run inside a literal that returns early, does not.
func TestTestMainThroughHelperOrClosure(t *testing.T) {
	test := func(main string) []SourceFile {
		return []SourceFile{
			file("s/s.go", "package s\n\nfunc F() int { return 1 }\n"),
			file("s/s_test.go", "package s\n\nimport (\n\t\"os\"\n\t\"testing\"\n)\n\nfunc run(m *testing.M) int { return m.Run() }\n\n"+main+"\nfunc TestF(t *testing.T) { _ = F() }\n"),
		}
	}
	cases := []struct{ name, main, want string }{
		{"code := run(m); exit", "func TestMain(m *testing.M) {\n\tcode := run(m)\n\tos.Exit(code)\n}\n", "s.TestF"},
		{"code := run(m); cleanup; exit", "func TestMain(m *testing.M) {\n\tcode := run(m)\n\tprintln(\"done\")\n\tos.Exit(code)\n}\n", "s.TestF"},
		{"exit of an immediately called literal", "func TestMain(m *testing.M) {\n\tos.Exit(func() int {\n\t\tdefer println(\"x\")\n\t\treturn m.Run()\n\t}())\n}\n", "s.TestF"},
		{"code from a called literal", "func TestMain(m *testing.M) {\n\tvar code int\n\tfunc() { code = m.Run() }()\n\tos.Exit(code)\n}\n", "s.TestF"},
		{"gate, then helper", "func TestMain(m *testing.M) {\n\tif os.Getenv(\"X\") == \"\" {\n\t\tos.Exit(0)\n\t}\n\tcode := run(m)\n\tos.Exit(code)\n}\n", ""},
		{"gate inside the literal", "func TestMain(m *testing.M) {\n\tos.Exit(func() int {\n\t\tif os.Getenv(\"X\") == \"\" {\n\t\t\treturn 0\n\t\t}\n\t\treturn m.Run()\n\t}())\n}\n", ""},
		{"helper under a condition", "func TestMain(m *testing.M) {\n\tif os.Getenv(\"X\") != \"\" {\n\t\tos.Exit(run(m))\n\t}\n}\n", ""},
		{"a setup that takes m, then a gate, then m.Run", "func setup(m *testing.M) {}\n\nfunc TestMain(m *testing.M) {\n\tsetup(m)\n\tif os.Getenv(\"X\") == \"\" {\n\t\tos.Exit(0)\n\t}\n\tos.Exit(m.Run())\n}\n", ""},
		{"a literal that is called later", "func TestMain(m *testing.M) {\n\tr := func() int { return m.Run() }\n\tos.Exit(r())\n}\n", ""},
	}
	for _, c := range cases {
		if got := testNames(modRun(test(c.main)...)); got != c.want {
			t.Errorf("%s: tests %q, want %q", c.name, got, c.want)
		}
	}
}

// http.DefaultServeMux is one mux per program: two `package main` directories do not collide.
func TestDefaultServeMuxPerProgram(t *testing.T) {
	prog := func(dir, handler string) SourceFile {
		return file(dir+"/main.go", "package main\n\nimport \"net/http\"\n\nfunc "+handler+"(w http.ResponseWriter, r *http.Request) {}\n\nfunc main() {\n\thttp.HandleFunc(\"/healthz\", "+handler+")\n\thttp.ListenAndServe(\":0\", nil)\n}\n")
	}
	lib := file("internal/web/web.go", "package web\n\nimport \"net/http\"\n\nfunc Healthz(w http.ResponseWriter, r *http.Request) {}\n\nfunc init() { http.HandleFunc(\"/healthz\", Healthz) }\n")
	second := file("cmd/api/extra.go", "package main\n\nimport \"net/http\"\n\nfunc init() { http.HandleFunc(\"/healthz\", other) }\n\nfunc other(w http.ResponseWriter, r *http.Request) {}\n")
	cases := []struct {
		name  string
		files []SourceFile
		want  string
	}{
		{"two programs", []SourceFile{prog("cmd/api", "a"), prog("cmd/worker", "w")}, "* /healthz -> main.a [verified]; * /healthz -> main.w [verified]"},
		{"two files of one program", []SourceFile{prog("cmd/api", "a"), second, prog("cmd/worker", "w")}, "* /healthz -> main.a [heuristic]; * /healthz -> main.other [heuristic]; * /healthz -> main.w [heuristic]"},
		{"a program and a library package", []SourceFile{prog("cmd/api", "a"), lib}, "* /healthz -> main.a [heuristic]; * /healthz -> web.Healthz [heuristic]"},
	}
	for _, c := range cases {
		if got := routeEdges(modRun(c.files...)); got != c.want {
			t.Errorf("%s: edges %q, want %q", c.name, got, c.want)
		}
	}
}
