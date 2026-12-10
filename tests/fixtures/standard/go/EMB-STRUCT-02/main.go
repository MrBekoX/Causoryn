package main

type Base struct{ ID int }

type User struct {
	*Base
}

func main() { _ = User{} }
