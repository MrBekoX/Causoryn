package app

import "net/http"

func list(w http.ResponseWriter, r *http.Request)   {}
func create(w http.ResponseWriter, r *http.Request) {}

func Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/items", list)
	mux.HandleFunc("/items/new", create)
	return mux
}
