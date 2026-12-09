package app

import "github.com/gin-gonic/gin"

func listUsers(c *gin.Context) {}

func Router() *gin.Engine {
	r := gin.New()
	g := r.Group("/users")
	g.GET("", listUsers)
	return r
}
