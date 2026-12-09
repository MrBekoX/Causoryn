package app

import "github.com/gin-gonic/gin"

func head(c *gin.Context) {}
func opts(c *gin.Context) {}

func Router() *gin.Engine {
	r := gin.New()
	r.HEAD("/ping", head)
	r.OPTIONS("/ping", opts)
	return r
}
