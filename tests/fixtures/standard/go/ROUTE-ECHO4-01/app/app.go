package app

import "github.com/labstack/echo/v4"

func list(c echo.Context) error   { return nil }
func create(c echo.Context) error { return nil }
func update(c echo.Context) error { return nil }
func remove(c echo.Context) error { return nil }
func patch(c echo.Context) error  { return nil }

func Router() *echo.Echo {
	e := echo.New()
	e.GET("/items", list)
	e.POST("/items", create)
	e.PUT("/items/:id", update)
	e.DELETE("/items/:id", remove)
	e.PATCH("/items/:id", patch)
	return e
}
