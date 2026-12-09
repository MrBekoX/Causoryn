package app

import "github.com/gin-gonic/gin"

func Router() *gin.Engine {
	r := gin.New()
	r.Static("/assets", "./assets")
	return r
}
