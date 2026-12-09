package app

import (
	"github.com/go-chi/chi/v5"

	"example.com/row/handlers"
)

func Router() chi.Router {
	r := chi.NewRouter()
	r.Get("/users", handlers.ListUsers)
	return r
}
