package app

import "net/http"

func getItem(w http.ResponseWriter, r *http.Request)    {}
func deleteItem(w http.ResponseWriter, r *http.Request) {}

func Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /items/{id}", getItem)
	mux.HandleFunc("DELETE /items/{id}", deleteItem)
	return mux
}
