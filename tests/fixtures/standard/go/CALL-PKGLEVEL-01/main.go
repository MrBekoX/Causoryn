package main

func load() int { return 1 }

var cfg = load()

var fn = func() int { return load() }

func main() { _ = cfg; _ = fn() }
