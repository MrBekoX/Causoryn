package app

import "github.com/labstack/echo/v4"

type Server struct{ e *echo.Echo }

func (s *Server) routes() { s.e.GET("/ready", s.ready) }

func (s *Server) ready(c echo.Context) error { return nil }

func Router() *echo.Echo {
	s := &Server{e: echo.New()}
	s.routes()
	return s.e
}
