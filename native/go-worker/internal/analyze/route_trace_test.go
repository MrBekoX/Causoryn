package analyze

import "testing"

const (
	chiPre  = "package app\n\nimport (\n\t\"net/http\"\n\n\t\"github.com/go-chi/chi/v5\"\n)\n\nfunc h(w http.ResponseWriter, r *http.Request) {}\n\n"
	chiSub  = "func newAPI() chi.Router {\n\tr := chi.NewRouter()\n\tr.Get(\"/users\", h)\n\treturn r\n}\n\n"
	httpPre = "package app\n\nimport \"net/http\"\n\nfunc h(w http.ResponseWriter, r *http.Request) {}\n\n"
)

// Package variables, other files and packages, the served set, untraced strips,
// (package, name) keys and the echo prefix.
func TestRound5Routers(t *testing.T) {
	chiRoot := func(body string) string {
		return chiPre + chiSub + body + "func Handler() http.Handler {\n\tr := chi.NewRouter()\n\tr.Get(\"/health\", h)\n\tr.Mount(\"/users\", api)\n\treturn r\n}\n"
	}
	cases := []struct {
		name  string
		files []SourceFile
		want  string
	}{
		{"package var from a call, mounted", []SourceFile{file("app.go", chiRoot("var api = newAPI()\n\n"))}, "GET /health"},
		{"package var in another file", []SourceFile{file("app.go", chiPre+chiSub+"func Handler() http.Handler {\n\tr := chi.NewRouter()\n\tr.Get(\"/health\", h)\n\tr.Mount(\"/users\", api)\n\treturn r\n}\n"), file("vars.go", "package app\n\nvar api = newAPI()\n")}, "GET /health"},
		{"package var assigned in init", []SourceFile{file("app.go", chiRoot("var api chi.Router\n\nfunc init() { api = newAPI() }\n\n"))}, "GET /health"},
		{"exported var of another package", []SourceFile{file("users/u.go", "package users\n\nimport (\n\t\"net/http\"\n\n\t\"github.com/go-chi/chi/v5\"\n)\n\nfunc h(w http.ResponseWriter, r *http.Request) {}\n\nvar Router = build()\n\nfunc build() chi.Router {\n\tr := chi.NewRouter()\n\tr.Get(\"/\", h)\n\treturn r\n}\n"),
			file("app.go", "package app\n\nimport (\n\t\"net/http\"\n\n\t\"github.com/go-chi/chi/v5\"\n\n\t\"example.com/m/users\"\n)\n\nfunc h(w http.ResponseWriter, r *http.Request) {}\n\nfunc Handler() http.Handler {\n\tr := chi.NewRouter()\n\tr.Get(\"/health\", h)\n\tr.Mount(\"/users\", users.Router)\n\treturn r\n}\n")}, "GET /health"},
		{"stripped var from a call, other file", []SourceFile{file("app.go", httpPre+"func Handler() http.Handler {\n\tmux := http.NewServeMux()\n\tmux.HandleFunc(\"/health\", h)\n\tmux.Handle(\"/api/\", http.StripPrefix(\"/api\", api))\n\treturn mux\n}\n"), file("vars.go", "package app\n\nimport \"net/http\"\n\nvar api = build()\n\nfunc build() *http.ServeMux {\n\tm := http.NewServeMux()\n\tm.HandleFunc(\"/users\", h)\n\treturn m\n}\n")}, "* /api/; * /health"},
		{"served struct: the field router is mounted", []SourceFile{file("app.go", chiPre+"func newUsers() http.Handler {\n\tr := chi.NewRouter()\n\tr.Get(\"/{id}\", h)\n\treturn r\n}\n\ntype Server struct{ users http.Handler }\n\nfunc NewServer() *Server { return &Server{users: newUsers()} }\n\nfunc (s *Server) Routes() chi.Router {\n\tr := chi.NewRouter()\n\tr.Get(\"/health\", h)\n\tr.Mount(\"/users\", s.users)\n\treturn r\n}\n\nfunc Router() chi.Router { return NewServer().Routes() }\n"),
			file("cmd/main.go", "package main\n\nimport (\n\t\"net/http\"\n\n\t\"example.com/m\"\n)\n\nfunc main() { http.ListenAndServe(\":80\", app.Router()) }\n")}, "GET /health"},
		{"strip of a struct field", []SourceFile{file("app.go", httpPre+"type S struct{ api http.Handler }\n\nfunc New() *S {\n\tm := http.NewServeMux()\n\tm.HandleFunc(\"/users\", h)\n\treturn &S{api: m}\n}\n\nfunc (s *S) Routes() http.Handler {\n\tmux := http.NewServeMux()\n\tmux.HandleFunc(\"/health\", h)\n\tmux.Handle(\"/api/\", http.StripPrefix(\"/api\", s.api))\n\treturn mux\n}\n")}, ""},
		{"mount of a call of a function literal", []SourceFile{file("app.go", chiPre+"func Handler() http.Handler {\n\tr := chi.NewRouter()\n\tr.Get(\"/health\", h)\n\tr.Mount(\"/admin\", func() http.Handler {\n\t\tsub := chi.NewRouter()\n\t\tsub.Get(\"/stats\", h)\n\t\treturn sub\n\t}())\n\treturn r\n}\n")}, ""},
		{"ServeHTTP of a router inside a literal", []SourceFile{file("app.go", httpPre+"func Handler() http.Handler {\n\tapi := http.NewServeMux()\n\tapi.HandleFunc(\"/users\", h)\n\tmux := http.NewServeMux()\n\tmux.HandleFunc(\"/api/\", func(w http.ResponseWriter, r *http.Request) { api.ServeHTTP(w, r) })\n\treturn mux\n}\n")}, "* /api/"},
		{"same constructor name in another package", []SourceFile{file("users/u.go", "package users\n\nimport (\n\t\"net/http\"\n\n\t\"github.com/go-chi/chi/v5\"\n)\n\nfunc h(w http.ResponseWriter, r *http.Request) {}\n\nfunc New() chi.Router {\n\tr := chi.NewRouter()\n\tr.Get(\"/x\", h)\n\treturn r\n}\n"),
			file("app.go", "package app\n\nimport (\n\t\"net/http\"\n\n\t\"github.com/go-chi/chi/v5\"\n\n\t\"example.com/m/users\"\n)\n\nfunc h(w http.ResponseWriter, r *http.Request) {}\n\nfunc New() chi.Router {\n\tr := chi.NewRouter()\n\tr.Get(\"/health\", h)\n\tr.Mount(\"/users\", users.New())\n\treturn r\n}\n")}, "GET /health"},
		{"router served through a helper parameter", []SourceFile{file("router/r.go", "package router\n\nimport (\n\t\"net/http\"\n\n\t\"github.com/go-chi/chi/v5\"\n)\n\nfunc h(w http.ResponseWriter, r *http.Request) {}\n\nfunc New() chi.Router {\n\tr := chi.NewRouter()\n\tr.Get(\"/health\", h)\n\tr.Handle(\"/static/*\", http.FileServer(http.Dir(\"web\")))\n\treturn r\n}\n"),
			file("server/s.go", "package server\n\nimport \"net/http\"\n\nfunc Run(addr string, h http.Handler) error { return http.ListenAndServe(addr, h) }\n"),
			file("cmd/main.go", "package main\n\nimport (\n\t\"example.com/m/router\"\n\t\"example.com/m/server\"\n)\n\nfunc main() { server.Run(\":80\", router.New()) }\n")}, "* /static/*; GET /health"},
	}
	for _, c := range cases {
		if got := endpointNames(modRun(c.files...)); got != c.want {
			t.Errorf("%s: endpoints %q, want %q", c.name, got, c.want)
		}
	}
}

func TestEchoSlashlessGroup(t *testing.T) {
	pre := "package app\n\nimport \"github.com/labstack/echo/v4\"\n\nfunc a(c echo.Context) error { return nil }\n\n"
	cases := []struct{ name, body, want string }{
		{"group", "func Handler() *echo.Echo {\n\te := echo.New()\n\tg := e.Group(\"api\")\n\tg.GET(\"/a\", a)\n\treturn e\n}\n", "GET /api/a"},
		{"nested", "func Handler() *echo.Echo {\n\te := echo.New()\n\tg := e.Group(\"api\").Group(\"v1\")\n\tg.GET(\"/a\", a)\n\treturn e\n}\n", "GET /apiv1/a"},
		{"empty prefix", "func Handler() *echo.Echo {\n\te := echo.New()\n\tg := e.Group(\"\")\n\tg.GET(\"/a\", a)\n\treturn e\n}\n", "GET /a"},
		{"slash-less route on the router", "func Handler() *echo.Echo {\n\te := echo.New()\n\te.GET(\"a\", a)\n\treturn e\n}\n", ""},
	}
	for _, c := range cases {
		if got := endpointNames(modRun(file("app.go", pre+c.body))); got != c.want {
			t.Errorf("%s: endpoints %q, want %q", c.name, got, c.want)
		}
	}
}
