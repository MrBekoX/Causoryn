package app

import "net/http"

var metrics http.Handler = http.NotFoundHandler()

func Handler() http.Handler {
	mux := http.NewServeMux()
	mux.Handle("/metrics", metrics)
	return mux
}
