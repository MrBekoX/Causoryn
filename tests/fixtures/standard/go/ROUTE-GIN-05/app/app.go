package app

import "github.com/gin-gonic/gin"

func listUsers(c *gin.Context)  {}
func createUser(c *gin.Context) {}

func registerUsers(rg *gin.RouterGroup) {
	rg.GET("/users", listUsers)
	rg.POST("/users", createUser)
}

func Router() *gin.Engine {
	r := gin.New()
	registerUsers(r.Group("/v1"))
	return r
}
