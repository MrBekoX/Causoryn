package app

import "net/http"

func getItem(w http.ResponseWriter, r *http.Request)  {}
func postItem(w http.ResponseWriter, r *http.Request) {}

func Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /items", getItem)
	mux.HandleFunc("POST /items", postItem)
	return mux
}
