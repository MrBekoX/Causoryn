package app

import (
	"github.com/labstack/echo/v4"

	"example.com/row/handlers"
)

func Router() *echo.Echo {
	e := echo.New()
	e.GET("/users", handlers.ListUsers)
	return e
}
