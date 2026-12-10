package app

import "net/http"

func hello(w http.ResponseWriter, r *http.Request) {}

func Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/hello", hello)
	mux.HandleFunc("/hi", hello)
	return mux
}
