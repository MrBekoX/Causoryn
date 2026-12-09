package app

import "github.com/labstack/echo/v4"

func Router() *echo.Echo {
	e := echo.New()
	e.GET("/inline", func(c echo.Context) error { return nil })
	return e
}
