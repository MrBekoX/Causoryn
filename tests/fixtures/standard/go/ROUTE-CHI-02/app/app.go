package app

import (
	"net/http"

	"github.com/go-chi/chi/v5"
)

func listUsers(w http.ResponseWriter, r *http.Request) {}
func getUser(w http.ResponseWriter, r *http.Request)   {}

func Router() chi.Router {
	r := chi.NewRouter()
	r.Route("/users", func(r chi.Router) {
		r.Get("/", listUsers)
		r.Get("/{id}", getUser)
	})
	return r
}
