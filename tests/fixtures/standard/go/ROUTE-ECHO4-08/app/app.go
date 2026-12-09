package app

import "github.com/labstack/echo/v4"

func tunnel(c echo.Context) error { return nil }
func trace(c echo.Context) error  { return nil }

func Router() *echo.Echo {
	e := echo.New()
	e.CONNECT("/tunnel", tunnel)
	e.TRACE("/trace", trace)
	return e
}
