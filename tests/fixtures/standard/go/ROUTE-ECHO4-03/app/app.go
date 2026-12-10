package app

import "github.com/labstack/echo/v4"

func listOrders(c echo.Context) error { return nil }

func Router() *echo.Echo {
	e := echo.New()
	api := e.Group("/api")
	v1 := api.Group("/v1")
	v1.GET("/orders", listOrders)
	return e
}
