package app

import "github.com/labstack/echo/v4"

func form(c echo.Context) error { return nil }

func Router() *echo.Echo {
	e := echo.New()
	e.Match([]string{"GET", "POST"}, "/form", form)
	return e
}
