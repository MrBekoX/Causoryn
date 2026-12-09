package app

import "github.com/gin-gonic/gin"

const apiPrefix = "/api"

func health(c *gin.Context) {}

func Router() *gin.Engine {
	r := gin.New()
	r.GET(apiPrefix+"/health", health)
	return r
}
