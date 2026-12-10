package app

import "net/http"

func item(w http.ResponseWriter, r *http.Request) {}

func Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/items/{id}", item)
	return mux
}
