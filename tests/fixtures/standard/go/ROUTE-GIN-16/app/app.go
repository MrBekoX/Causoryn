package app

import "github.com/gin-gonic/gin"

type Server struct{ engine *gin.Engine }

func (s *Server) routes() {
	s.engine.GET("/ready", s.ready)
}

func (s *Server) ready(c *gin.Context) {}

func Router() *gin.Engine {
	s := &Server{engine: gin.New()}
	s.routes()
	return s.engine
}
