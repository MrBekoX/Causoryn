package app

import (
	"net/http"

	"github.com/gorilla/mux"
)

func listUsers(w http.ResponseWriter, r *http.Request) {}

func Router() *mux.Router {
	r := mux.NewRouter()
	api := r.PathPrefix("/api").Subrouter()
	api.HandleFunc("/users", listUsers).Methods("GET")
	return r
}
