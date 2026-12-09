package app

import "github.com/gin-gonic/gin"

func authRequired(c *gin.Context) {}
func dashboard(c *gin.Context)    {}

func Router() *gin.Engine {
	r := gin.New()
	admin := r.Group("/admin", authRequired)
	admin.GET("/dashboard", dashboard)
	return r
}
