package app

import (
	"net/http"

	"github.com/go-chi/chi/v5"
)

func listOrders(w http.ResponseWriter, r *http.Request) {}

func ordersRoutes(r chi.Router) {
	r.Get("/", listOrders)
}

func Router() chi.Router {
	r := chi.NewRouter()
	r.Route("/orders", ordersRoutes)
	return r
}
