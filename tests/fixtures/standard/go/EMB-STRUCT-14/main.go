package main

import "example.com/row/model"

type Base struct{ ID int }

type User struct {
	Base
	Other model.Base
}

func main() { _ = User{} }
