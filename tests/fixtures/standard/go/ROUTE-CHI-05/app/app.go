package app

import (
	"net/http"

	"github.com/go-chi/chi/v5"
)

func logger(next http.Handler) http.Handler { return next }
func dashboard(w http.ResponseWriter, r *http.Request) {}

func Router() chi.Router {
	r := chi.NewRouter()
	r.Group(func(r chi.Router) {
		r.Use(logger)
		r.Get("/dashboard", dashboard)
	})
	return r
}
