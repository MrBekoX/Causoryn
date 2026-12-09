package app

import "github.com/labstack/echo/v4"

func getUser(c echo.Context) error { return nil }
func getFile(c echo.Context) error { return nil }

func Router() *echo.Echo {
	e := echo.New()
	e.GET("/users/:id", getUser)
	e.GET("/files/*", getFile)
	return e
}
