package app

import (
	"net/http"

	"github.com/go-chi/chi/v5"
)

func purge(w http.ResponseWriter, r *http.Request) {}
func fetch(w http.ResponseWriter, r *http.Request) {}

func Router() chi.Router {
	r := chi.NewRouter()
	r.Method("POST", "/cache", http.HandlerFunc(purge))
	r.MethodFunc("GET", "/cache", fetch)
	return r
}
