package app

import "net/http"

func item(w http.ResponseWriter, r *http.Request)  {}
func items(w http.ResponseWriter, r *http.Request) {}

func Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /items/{id}", item)
	mux.HandleFunc("GET /items/{$}", items)
	return mux
}
