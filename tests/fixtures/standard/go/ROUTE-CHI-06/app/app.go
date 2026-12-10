package app

import (
	"net/http"

	"github.com/go-chi/chi/v5"
)

func auth(next http.Handler) http.Handler { return next }
func profile(w http.ResponseWriter, r *http.Request) {}

func Router() chi.Router {
	r := chi.NewRouter()
	r.With(auth).Get("/profile", profile)
	return r
}
