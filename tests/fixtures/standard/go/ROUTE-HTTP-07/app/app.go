package app

import "net/http"

func hello(w http.ResponseWriter, r *http.Request) {}

func Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("example.com/hello", hello)
	return mux
}
