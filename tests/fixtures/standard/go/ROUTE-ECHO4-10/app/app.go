package app

import "github.com/labstack/echo/v4"

func authRequired(next echo.HandlerFunc) echo.HandlerFunc { return next }
func dashboard(c echo.Context) error                      { return nil }

func Router() *echo.Echo {
	e := echo.New()
	admin := e.Group("/admin", authRequired)
	admin.GET("/dashboard", dashboard)
	return e
}
