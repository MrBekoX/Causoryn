package app

import (
	"net/http"

	"example.com/row/handlers"
)

func Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/list", handlers.List)
	return mux
}
