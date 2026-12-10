package app

import "github.com/labstack/echo/v4"

func purge(c echo.Context) error { return nil }

func Router() *echo.Echo {
	e := echo.New()
	e.Add("PURGE", "/cache", purge)
	return e
}
