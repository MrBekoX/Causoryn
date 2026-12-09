package app

import "github.com/gin-gonic/gin"

func list(c *gin.Context)   {}
func create(c *gin.Context) {}
func update(c *gin.Context) {}
func patch(c *gin.Context)  {}
func remove(c *gin.Context) {}

func Router() *gin.Engine {
	r := gin.New()
	r.GET("/items", list)
	r.POST("/items", create)
	r.PUT("/items/:id", update)
	r.PATCH("/items/:id", patch)
	r.DELETE("/items/:id", remove)
	return r
}
