package app

import "github.com/gin-gonic/gin"

type Handlers struct{}

func (h *Handlers) List(c *gin.Context) {}

func Router() *gin.Engine {
	r := gin.New()
	h := &Handlers{}
	r.GET("/things", h.List)
	return r
}
