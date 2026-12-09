package app

import "github.com/labstack/echo/v5"

func list(c *echo.Context) error   { return nil }
func create(c *echo.Context) error { return nil }

func Router() *echo.Echo {
	e := echo.New()
	e.GET("/items", list)
	e.POST("/items", create)
	return e
}
