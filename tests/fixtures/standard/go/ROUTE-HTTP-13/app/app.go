package app

import "net/http"

const pathStatus = "/status"

func status(w http.ResponseWriter, r *http.Request) {}

func Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc(pathStatus, status)
	return mux
}
