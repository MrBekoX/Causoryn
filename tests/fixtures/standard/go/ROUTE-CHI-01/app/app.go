package app

import (
	"net/http"

	"github.com/go-chi/chi/v5"
)

func list(w http.ResponseWriter, r *http.Request)   {}
func create(w http.ResponseWriter, r *http.Request) {}
func update(w http.ResponseWriter, r *http.Request) {}
func patch(w http.ResponseWriter, r *http.Request)  {}
func remove(w http.ResponseWriter, r *http.Request) {}

func Router() chi.Router {
	r := chi.NewRouter()
	r.Get("/items", list)
	r.Post("/items", create)
	r.Put("/items/{id}", update)
	r.Patch("/items/{id}", patch)
	r.Delete("/items/{id}", remove)
	return r
}
