package app

import "net/http"

func x(w http.ResponseWriter, r *http.Request) {}

func Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET example.com/x", x)
	return mux
}
