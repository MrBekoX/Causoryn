package app

import "github.com/gin-gonic/gin"

func form(c *gin.Context) {}

func Router() *gin.Engine {
	r := gin.New()
	r.Match([]string{"GET", "POST"}, "/form", form)
	return r
}
