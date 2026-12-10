package app

import (
	"net/http"

	"github.com/go-chi/chi/v5"
)

func outer(w http.ResponseWriter, r *http.Request) {}
func inner(w http.ResponseWriter, r *http.Request) {}

func Router() chi.Router {
	root := chi.NewRouter()
	root.Get("/outer", outer)
	root.Route("/in", func(sub chi.Router) {
		sub.Get("/inner", inner)
		root.Get("/also-outer", outer)
	})
	return root
}
