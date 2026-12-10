package main

type Base struct{ ID int }

type Entity = Base

type User struct {
	Entity
}

func main() { _ = User{} }
