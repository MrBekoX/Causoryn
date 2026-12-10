package main

import "example.com/row/log"

type logger struct{}

func (logger) Print(s string) {}

func run(l logger) {
	log := l
	log.Print("x")
}

func main() {
	log.Print("pkg")
	run(logger{})
}
