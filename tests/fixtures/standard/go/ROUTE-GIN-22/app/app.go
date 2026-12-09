package app

import (
	"github.com/gin-gonic/gin"

	"example.com/row/handlers"
)

func Router() *gin.Engine {
	r := gin.New()
	r.GET("/users", handlers.ListUsers)
	return r
}
