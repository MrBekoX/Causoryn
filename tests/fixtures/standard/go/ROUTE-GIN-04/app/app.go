package app

import "github.com/gin-gonic/gin"

func listOrders(c *gin.Context) {}

func Router() *gin.Engine {
	r := gin.New()
	api := r.Group("/api")
	v2 := api.Group("/v2")
	{
		v2.GET("/orders", listOrders)
	}
	return r
}
