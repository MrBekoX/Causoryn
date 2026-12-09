package app

import "github.com/labstack/echo/v4"

func listUsers(c echo.Context) error { return nil }

func Router() *echo.Echo {
	e := echo.New()
	g := e.Group("/users")
	g.GET("", listUsers)
	return e
}
