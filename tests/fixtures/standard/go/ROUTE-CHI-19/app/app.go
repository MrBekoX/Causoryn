package app

import (
	"net/http"

	"github.com/go-chi/chi/v5"
)

func index(w http.ResponseWriter, r *http.Request) {}

func withLogging(h http.HandlerFunc) http.HandlerFunc { return h }

func Router() chi.Router {
	r := chi.NewRouter()
	r.Get("/", withLogging(index))
	return r
}
