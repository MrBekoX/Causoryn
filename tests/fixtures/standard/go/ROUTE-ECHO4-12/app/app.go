package app

import "github.com/labstack/echo/v4"

func listUsers(c echo.Context) error { return nil }

func registerUsers(g *echo.Group) {
	g.GET("/users", listUsers)
}

func Router() *echo.Echo {
	e := echo.New()
	registerUsers(e.Group("/v1"))
	return e
}
