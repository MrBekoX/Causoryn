package app

import "net/http"

func ping(w http.ResponseWriter, r *http.Request) {}

const prefix = "/api"

func Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc(prefix+"/v1/ping", ping)
	return mux
}
