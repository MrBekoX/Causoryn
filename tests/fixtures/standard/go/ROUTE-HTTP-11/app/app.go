package app

import "net/http"

type Server struct{}

func (s *Server) handleUsers(w http.ResponseWriter, r *http.Request) {}

func Handler() http.Handler {
	s := &Server{}
	mux := http.NewServeMux()
	mux.HandleFunc("/users", s.handleUsers)
	return mux
}
