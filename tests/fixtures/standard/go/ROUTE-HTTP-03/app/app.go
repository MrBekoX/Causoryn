package app

import "net/http"

func health(w http.ResponseWriter, r *http.Request) {}

func Handler() http.Handler {
	mux := http.NewServeMux()
	mux.Handle("/health", http.HandlerFunc(health))
	return mux
}
