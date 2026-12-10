package app

import (
	"net/http"

	"github.com/gin-gonic/gin"
)

func std(w http.ResponseWriter, r *http.Request) {}

func Router() *gin.Engine {
	r := gin.New()
	r.GET("/std", gin.WrapF(std))
	return r
}
