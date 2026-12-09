package app

import (
	"net/http"

	"github.com/go-chi/chi/v5"
)

func tunnel(w http.ResponseWriter, r *http.Request) {}
func trace(w http.ResponseWriter, r *http.Request)  {}

func Router() chi.Router {
	r := chi.NewRouter()
	r.Connect("/tunnel", tunnel)
	r.Trace("/trace", trace)
	return r
}
