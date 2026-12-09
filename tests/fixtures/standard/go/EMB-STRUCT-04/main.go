package main

import "example.com/row/model"

type User struct {
	model.Base
}

func main() { _ = User{} }
