package app

import "github.com/gin-gonic/gin"

func a1(c *gin.Context) {}
func b1(c *gin.Context) {}

func addA(r *gin.Engine) {
	g := r.Group("/a")
	g.GET("/x", a1)
}

func addB(r *gin.Engine) {
	g := r.Group("/b")
	g.GET("/x", b1)
}

func Router() *gin.Engine {
	r := gin.New()
	addA(r)
	addB(r)
	return r
}
