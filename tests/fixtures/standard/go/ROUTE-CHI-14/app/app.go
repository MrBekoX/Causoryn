package app

import (
	"net/http"

	"github.com/go-chi/chi/v5"
)

type Server struct{ r chi.Router }

func (s *Server) routes() { s.r.Get("/ready", s.ready) }

func (s *Server) ready(w http.ResponseWriter, r *http.Request) {}

func Router() chi.Router {
	s := &Server{r: chi.NewRouter()}
	s.routes()
	return s.r
}
