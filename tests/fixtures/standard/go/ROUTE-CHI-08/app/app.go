package app

import (
	"net/http"

	"github.com/go-chi/chi/v5"
)

func catchAll(w http.ResponseWriter, r *http.Request) {}

func Router() chi.Router {
	r := chi.NewRouter()
	r.HandleFunc("/any", catchAll)
	return r
}
