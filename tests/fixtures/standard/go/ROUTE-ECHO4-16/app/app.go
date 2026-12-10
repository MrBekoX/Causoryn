package app

import "github.com/labstack/echo/v4"

const base = "/api"

func health(c echo.Context) error { return nil }

func Router() *echo.Echo {
	e := echo.New()
	e.GET(base+"/health", health)
	return e
}
