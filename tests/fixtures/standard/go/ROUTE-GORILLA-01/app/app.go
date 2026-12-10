package app

import (
	"net/http"

	"github.com/gorilla/mux"
)

func list(w http.ResponseWriter, r *http.Request)   {}
func create(w http.ResponseWriter, r *http.Request) {}

func Router() *mux.Router {
	r := mux.NewRouter()
	r.HandleFunc("/items", list).Methods("GET")
	r.HandleFunc("/items", create).Methods("POST")
	return r
}
