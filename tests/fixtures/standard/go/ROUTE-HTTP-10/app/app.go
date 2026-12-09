package app

import "net/http"

func files(w http.ResponseWriter, r *http.Request) {}

func Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/files/{path...}", files)
	return mux
}
