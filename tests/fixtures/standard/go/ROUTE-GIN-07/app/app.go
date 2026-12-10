package app

import "github.com/gin-gonic/gin"

func purge(c *gin.Context) {}

func Router() *gin.Engine {
	r := gin.New()
	r.Handle("PURGE", "/cache", purge)
	r.Handle("GET", "/cache", purge)
	return r
}
