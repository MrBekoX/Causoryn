package app

import "github.com/labstack/echo/v5"

func adminPanel(c *echo.Context) error { return nil }

func authRequired(next echo.HandlerFunc) echo.HandlerFunc { return next }

func Router() *echo.Echo {
	e := echo.New()
	e.GET("/admin", adminPanel, authRequired)
	return e
}
