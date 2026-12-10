package app

import "net/http"

type Server struct{ mux *http.ServeMux }

func (s *Server) routes() {
	s.mux.HandleFunc("/orders", s.orders)
}

func (s *Server) orders(w http.ResponseWriter, r *http.Request) {}

func Handler() http.Handler {
	s := &Server{mux: http.NewServeMux()}
	s.routes()
	return s.mux
}
