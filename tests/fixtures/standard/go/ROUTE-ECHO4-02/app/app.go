package app

import "github.com/labstack/echo/v4"

func listUsers(c echo.Context) error { return nil }

func Router() *echo.Echo {
	e := echo.New()
	api := e.Group("/api")
	api.GET("/users", listUsers)
	return e
}
