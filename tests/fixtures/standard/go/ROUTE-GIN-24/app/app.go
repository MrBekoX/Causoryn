package app

import (
	"path"

	"github.com/gin-gonic/gin"
)

func health(c *gin.Context) {}

func Router() *gin.Engine {
	r := gin.New()
	base := "/api"
	r.GET(path.Join(base, "health"), health)
	return r
}
