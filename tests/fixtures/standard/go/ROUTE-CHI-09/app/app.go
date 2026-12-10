package app

import (
	"net/http"

	"github.com/go-chi/chi/v5"
)

func page(w http.ResponseWriter, r *http.Request) {}

func Router() chi.Router {
	r := chi.NewRouter()
	r.Handle("/page", http.HandlerFunc(page))
	return r
}
