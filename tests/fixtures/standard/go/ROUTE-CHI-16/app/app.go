package app

import (
	"net/http"

	"github.com/go-chi/chi/v5"
)

func index(w http.ResponseWriter, r *http.Request) {}
func aIndex(w http.ResponseWriter, r *http.Request) {}

func Router() chi.Router {
	r := chi.NewRouter()
	r.Get("/", index)
	r.Route("/a", func(r chi.Router) {
		r.Get("/", aIndex)
	})
	return r
}
