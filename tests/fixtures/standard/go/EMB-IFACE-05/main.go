package main

type Key interface {
	comparable
	String() string
}

type Anything interface {
	any
}

func main() {}
