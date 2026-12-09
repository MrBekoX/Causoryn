package app

import "net/http"

func ping(w http.ResponseWriter, r *http.Request) { w.Write([]byte("pong")) }

func Handler() http.Handler {
	http.HandleFunc("/ping", ping)
	return http.DefaultServeMux
}
