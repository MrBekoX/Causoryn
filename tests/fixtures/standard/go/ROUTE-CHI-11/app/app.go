package app

import (
	"net/http"

	"github.com/go-chi/chi/v5"
)

func getUser(w http.ResponseWriter, r *http.Request) {}
func getFile(w http.ResponseWriter, r *http.Request) {}

func Router() chi.Router {
	r := chi.NewRouter()
	r.Get("/users/{id:[0-9]+}", getUser)
	r.Get("/files/*", getFile)
	return r
}
