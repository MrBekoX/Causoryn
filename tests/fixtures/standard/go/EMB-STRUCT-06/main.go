package main

type wrapped struct {
	error
	op string
}

func main() { _ = wrapped{} }
