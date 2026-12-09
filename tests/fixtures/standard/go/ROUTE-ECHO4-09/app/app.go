package app

import "github.com/labstack/echo/v4"

func Router() *echo.Echo {
	e := echo.New()
	e.Static("/static", "public")
	return e
}
