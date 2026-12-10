package main

type Base struct{ ID int }

type User struct {
	Base
	Name string
}

func main() { _ = User{} }
