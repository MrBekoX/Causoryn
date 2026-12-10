package app

import "net/http"

func assets(w http.ResponseWriter, r *http.Request) {}
func index(w http.ResponseWriter, r *http.Request)  {}

func Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/static/", assets)
	mux.HandleFunc("/static", index)
	return mux
}
