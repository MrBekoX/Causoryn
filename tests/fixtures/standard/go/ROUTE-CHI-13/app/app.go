package app

import (
	"net/http"

	"github.com/go-chi/chi/v5"
)

type API struct{}

func (a *API) Health(w http.ResponseWriter, r *http.Request) {}

func Router() chi.Router {
	r := chi.NewRouter()
	a := &API{}
	r.Get("/health", a.Health)
	return r
}
