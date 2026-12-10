package app

import (
	"net/http"

	"github.com/gorilla/mux"
)

func ping(w http.ResponseWriter, r *http.Request) {}

func Router() *mux.Router {
	r := mux.NewRouter()
	r.HandleFunc("/ping", ping)
	return r
}
