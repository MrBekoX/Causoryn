package main

import "sync"

type Cache struct {
	sync.Mutex
	items map[string]int
}

func main() { _ = &Cache{} }
