package app

import "github.com/gin-gonic/gin"

func Router() *gin.Engine {
	r := gin.New()
	r.GET("/inline", func(c *gin.Context) { c.String(200, "ok") })
	return r
}
