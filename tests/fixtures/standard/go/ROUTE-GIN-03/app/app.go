package app

import "github.com/gin-gonic/gin"

func listUsers(c *gin.Context) {}

func Router() *gin.Engine {
	r := gin.New()
	v1 := r.Group("/v1")
	v1.GET("/users", listUsers)
	return r
}
