package app

import "github.com/gin-gonic/gin"

func catchAll(c *gin.Context) {}

func Router() *gin.Engine {
	r := gin.New()
	r.Any("/any", catchAll)
	return r
}
