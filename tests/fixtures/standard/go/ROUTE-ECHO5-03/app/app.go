package app

import "github.com/labstack/echo/v5"

func catchAll(c *echo.Context) error { return nil }

func Router() *echo.Echo {
	e := echo.New()
	e.Any("/any", catchAll)
	return e
}
