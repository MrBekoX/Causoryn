package main

import m "example.com/row/model"

type User struct {
	m.Base
}

func main() { _ = User{} }
