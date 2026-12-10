package main

type Base struct{ ID int }

type Outer struct {
	Base
	Inner struct {
		Base
		Extra int
	}
}

func main() { _ = Outer{} }
