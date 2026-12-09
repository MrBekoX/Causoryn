package app

import (
	"github.com/gin-gonic/gin"

	"example.com/row/handlers"
)

type Handlers struct{}

func (h *Handlers) ListUsers(c *gin.Context) {}

func register(r *gin.Engine, handlers *Handlers) {
	r.GET("/users", handlers.ListUsers)
}

func Router() *gin.Engine {
	r := gin.New()
	register(r, &Handlers{})
	r.GET("/legacy", handlersLegacy)
	return r
}

func handlersLegacy(c *gin.Context) { _ = handlers.ListUsers }
