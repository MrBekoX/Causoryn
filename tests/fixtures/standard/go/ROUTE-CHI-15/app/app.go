package app

import (
	"net/http"

	"github.com/go-chi/chi/v5"
)

func Router() chi.Router {
	r := chi.NewRouter()
	r.Get("/inline", func(w http.ResponseWriter, r *http.Request) {})
	return r
}
