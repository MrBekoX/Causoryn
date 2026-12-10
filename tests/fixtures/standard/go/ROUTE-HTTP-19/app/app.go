package app

import "net/http"

func index(w http.ResponseWriter, r *http.Request) {}

func Handler() http.Handler {
	mux := http.NewServeMux()
	index := func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }
	mux.HandleFunc("/index", index)
	return mux
}
