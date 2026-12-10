package main

import "example.com/row/ports"

type CachedStore interface {
	ports.Store
	Flush()
}

func main() {}
