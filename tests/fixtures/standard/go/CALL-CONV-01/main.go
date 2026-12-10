package main

import "time"

type ID int

func main() {
	_ = ID(3)
	_ = []byte("x")
	_ = time.Duration(5)
}
