package app

import "github.com/gin-gonic/gin"

func authRequired(c *gin.Context) {}
func adminPanel(c *gin.Context)   {}

func Router() *gin.Engine {
	r := gin.New()
	r.GET("/admin", authRequired, adminPanel)
	return r
}
