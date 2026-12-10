package app

import "github.com/gin-gonic/gin"

type API struct{}

func (a *API) Get(path string, out any) error   { return nil }
func (a *API) Post(path string, body any) error { return nil }

func Router() *gin.Engine {
	api := &API{}
	var out []string
	_ = api.Get("/v1/items", &out)
	_ = api.Post("/v1/items", out)
	return gin.New()
}
