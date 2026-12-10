package app

import "github.com/gin-gonic/gin"

func handler(c *gin.Context) {}

func Router() *gin.Engine {
	r := gin.New()
	handler := func(c *gin.Context) { c.Status(204) }
	r.GET("/shadow", handler)
	return r
}
