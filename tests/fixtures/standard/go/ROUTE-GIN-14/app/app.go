package app

import "github.com/gin-gonic/gin"

func getUser(c *gin.Context) {}
func getFile(c *gin.Context) {}

func Router() *gin.Engine {
	r := gin.New()
	r.GET("/users/:id", getUser)
	r.GET("/files/*path", getFile)
	return r
}
