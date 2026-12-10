package app

import (
	"net/http"

	"example.com/row/handlers"
)

type Handlers struct{}

func (h *Handlers) List(w http.ResponseWriter, r *http.Request) {}

func register(mux *http.ServeMux, handlers *Handlers) {
	mux.HandleFunc("/list", handlers.List)
}

func Handler() http.Handler {
	mux := http.NewServeMux()
	register(mux, &Handlers{})
	_ = handlers.List
	return mux
}
