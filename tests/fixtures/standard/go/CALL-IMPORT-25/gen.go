//go:build ignore

package main

import "fmt"

func fatal(msg string) { fmt.Println("gen:", msg) }

func main() { fatal("generated") }
