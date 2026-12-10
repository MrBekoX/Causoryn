package app

import "github.com/labstack/echo/v4"

func makeHandler(name string) echo.HandlerFunc {
	return func(c echo.Context) error { return c.String(200, name) }
}

func Router() *echo.Echo {
	e := echo.New()
	e.GET("/who", makeHandler("who"))
	return e
}
