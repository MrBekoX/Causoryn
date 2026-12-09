package app

import "net/http"

func home(w http.ResponseWriter, r *http.Request)     {}
func fallback(w http.ResponseWriter, r *http.Request) {}

func Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/{$}", home)
	mux.HandleFunc("/", fallback)
	return mux
}
