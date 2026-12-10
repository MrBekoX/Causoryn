package app

import (
	"net/http"

	"github.com/go-chi/chi/v5"
)

func adminHome(w http.ResponseWriter, r *http.Request)  {}
func adminUsers(w http.ResponseWriter, r *http.Request) {}

func adminRouter() chi.Router {
	r := chi.NewRouter()
	r.Get("/", adminHome)
	r.Get("/users", adminUsers)
	return r
}

func Router() chi.Router {
	r := chi.NewRouter()
	r.Mount("/admin", adminRouter())
	return r
}
